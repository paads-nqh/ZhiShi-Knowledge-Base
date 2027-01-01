"""Bounded model reranking, one request for small libraries, versioned in-memory cache."""
import copy
import hashlib
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from . import hybrid,model_settings
from .llm import load_prompt

_cache={}
_cache_lock=threading.Lock()
BATCH=8           # 每批最多 8 份候选
CONCURRENCY=4     # 同时最多 4 批（28 份约 8 秒，30 份约 9 秒）


def search(conn, query, limit, filters, broad=False, progress=None):
    report=progress or (lambda *args,**kwargs:None)
    options={k:filters.get(k) for k in ('source_type','time_from','time_to','category_path','tag','file_type','scope')}
    report(5,'本地召回与标题匹配')
    local_counts={}
    def count_local(percent,stage,**counts):local_counts.update(counts)
    local=hybrid.hybrid_search(conn,query,limit,broad=broad,progress=count_local,**options)
    report(8,'候选召回完成，尚未生成最终结果')
    from .library_tools import format_intent
    if filters.get('scope')!='title' and format_intent(query):
        return {'results':local,'search_method':'local','message':'按原文件格式筛选完成；此类条件无需调用模型。'}
    if filters.get('scope')=='title':
        return {'results':local,'search_method':'local','message':'仅标题/文件名查找已由本地完成，无需调用模型。'}
    conds=[];args=[]
    for key,op in [('source_type','='),('time_from','>='),('time_to','<=')]:
        if filters.get(key) is not None:
            col='source_type' if key=='source_type' else 'created_at'
            conds.append(f'd.{col}{op}?');args.append(filters[key])
    if filters.get('category_path'):
        cp=filters['category_path'].strip('/')
        conds.append('(d.category_path=? OR substr(d.category_path,1,?)=?)');args.extend([cp,len(cp)+1,cp+'/'])
    if filters.get('tag'):
        conds.append('EXISTS(SELECT 1 FROM document_tags dt JOIN tags t ON t.id=dt.tag_id WHERE dt.doc_id=d.id AND t.name=?)');args.append(filters['tag'])
    from .library_tools import format_condition
    condition,values=format_condition(filters.get('file_type'))
    if condition:conds.append(condition);args.extend(values)
    where=' WHERE '+' AND '.join(conds) if conds else ''
    total=conn.execute('SELECT COUNT(*) FROM documents d'+where,args).fetchone()[0]
    if not total:return {'results':[],'search_method':'local','message':'筛选范围内暂无资料，未调用模型。'}
    version=tuple(conn.execute('SELECT COUNT(*),MAX(id),MAX(updated_at),SUM(updated_at) FROM documents').fetchone())
    prompt_version=hashlib.sha256((load_prompt('search_rank')+load_prompt('search_plan')).encode()).hexdigest()
    profile_version=model_settings.PATH.stat().st_mtime_ns if model_settings.PATH.exists() else 0
    key=json.dumps([query,limit,filters,broad,version,prompt_version,profile_version],sort_keys=True)
    with _cache_lock:
        cached=_cache.get(key)
        if cached and time.monotonic()-cached[0]<180:
            result=copy.deepcopy(cached[1]);result['message']='复用最近检索结果（文库与配置未变化）。'+result['message'];report(96,'命中检索缓存',total=len(result['results']),processed=len(result['results']),matched=len(result['results']),excluded=0);return result
    try:
        model=model_settings.build('search')
        queries=[]
        pool={x['id']:x for x in hybrid.hybrid_search(conn,query,60,broad=True,**options)}
        if total<=60:
            rows=conn.execute('SELECT d.*,b.clean_text,f.file_type FROM documents d JOIN document_bodies b ON b.doc_id=d.id LEFT JOIN document_files f ON f.doc_id=d.id'+where+' ORDER BY d.created_at DESC,d.id DESC',args)
            for r in rows:
                pool.setdefault(r['id'],{'id':r['id'],'title':r['title'],'summary':r['summary'] or '',
                    'source_type':r['source_type'],'status':r['status'],'category_path':r['category_path'],
                    'created_at':r['created_at'],'file_type':r['file_type'],'tags':(r['tags'] or '').split(','),'snippet':''})
        else:
            # Large libraries need semantic query expansion to avoid a lexical-only ceiling.
            report(18,'扩展自然语言查询（大文库）')
            plan=model._ask_json('search_plan',query=query)
            if not isinstance(plan,dict):raise ValueError('Invalid plan')
            queries=[q.strip()[:160] for q in plan.get('queries',[]) if isinstance(q,str) and q.strip()][:4]
            rankings=[list(pool.values())]
            for q in queries:rankings.append(hybrid.hybrid_search(conn,q,60,broad=True,**options))
            scores={}
            for ranking in rankings:
                for rank,item in enumerate(ranking):
                    pool.setdefault(item['id'],item);scores[item['id']]=scores.get(item['id'],0)+1/(60+rank)
            pool={i:pool[i] for i in sorted(pool,key=lambda i:scores.get(i,0),reverse=True)[:60]}
        report(35,'准备相关段落',total=len(pool),processed=0,matched=0,excluded=0)
        candidates=[];allowed={}
        for item in pool.values():
            body=conn.execute('SELECT clean_text FROM document_bodies WHERE doc_id=?',(item['id'],)).fetchone()[0]
            from .concepts import query_groups, contains
            terms=[t for g in query_groups(query) for t in g]
            paragraphs=[body[i:i+450] for i in range(0,len(body),350)]
            ranked=sorted(enumerate(paragraphs),key=lambda pair:(-sum(contains(pair[1],t) for t in terms),pair[0]))
            relevant=[part for _,part in ranked[:2] if any(contains(part,t) for t in terms)]
            pieces=[body[:420],item.get('snippet','')[:350],*relevant]
            if len(body)>700:pieces.extend([body[len(body)//2:len(body)//2+180],body[-180:]])
            excerpt='\n'.join(dict.fromkeys(p for p in pieces if p))
            allowed[item['id']]=(item,excerpt)
            candidates.append({'id':item['id'],'title':item['title'],'summary':item['summary'][:150],'excerpt':excerpt})
        if not candidates:return {'results':local,'search_method':'local','message':'未召回语义候选，显示本地结果。'}
        batches=[candidates[i:i+BATCH] for i in range(0,len(candidates),BATCH)]
        results=[dict(x,match_reason='标题完整匹配 · 本地确认') for x in local if x.get('exact_title')]
        seen={x['id'] for x in results};state={'valid':0,'hits':0}
        report(45,f'模型判断相关性（{len(batches)} 批 × 最多 {BATCH} 份，{CONCURRENCY} 批并发）',
               total=len(candidates),processed=0,matched=0,excluded=0)
        started=time.monotonic()
        done={'batch':0,'docs':0}
        prog=threading.Lock()
        errors=[]

        def absorb(out):
            """校验并吸收一批模型的返回；逐字引用必须出现在该候选的节选里。"""
            if not isinstance(out,dict) or not isinstance(out.get('results'),list):raise ValueError('Invalid ranking')
            state['hits']+=len(out['results'])
            for hit in out['results'][:60]:
                if not isinstance(hit,dict):continue
                ident=hit.get('id');level=hit.get('relevance');quote=hit.get('quote')
                if type(ident) is not int or ident not in allowed or ident in seen or level not in ('direct','related'):continue
                item,excerpt=allowed[ident]
                if not isinstance(quote,str) or not 4<=len(quote.strip())<=300 or quote not in excerpt:continue
                state['valid']+=1
                if not broad and level!='direct':continue
                seen.add(ident);item=dict(item)
                item.update(via=['model'],snippet=quote,matched_terms=[],partial=level!='direct',
                    match_reason='模型判断：'+('直接相关' if level=='direct' else '补充相关')+' · '+str(hit.get('reason',''))[:100],evidence=quote)
                results.append(item)

        def worker(batch):
            out=model._ask_json('search_rank',query=query,
                candidates=json.dumps(batch,ensure_ascii=False,separators=(',',':')))
            with prog:
                done['batch']+=1;done['docs']+=len(batch)
                report(45+int(40*done['batch']/len(batches)),
                       f'模型判断 {done["batch"]}/{len(batches)} 批已完成',
                       total=len(candidates),processed=done['docs'],
                       matched=len(results),excluded=max(0,done['docs']-len(results)))
            return out

        pool_exec=ThreadPoolExecutor(max_workers=CONCURRENCY,thread_name_prefix='kb-rank')
        futures=[]
        try:
            futures=[pool_exec.submit(worker,batch) for batch in batches]
            for future in as_completed(futures):
                if future.cancelled():continue
                try:
                    out=future.result()
                except InterruptedError:
                    raise
                except Exception as error:
                    errors.append(error);continue
                try:
                    absorb(out)
                except ValueError as error:
                    errors.append(error)
        finally:
            for future in futures:future.cancel()
            pool_exec.shutdown(wait=False)
        seconds=round(time.monotonic()-started,1)
        if errors and not state['valid'] and len(errors)>=len(batches):raise errors[0]
        if state['hits'] and not state['valid'] and not results:raise ValueError('Unverifiable evidence')
        note=f'；其中 {len(errors)} 批失败，已合并其余批次' if errors else ''
        results.sort(key=lambda x:(not x.get('exact_title',False),x.get('partial',False)))
        report(85,f'模型判断完成，用时 {seconds} 秒',processed=len(candidates),matched=len(results))
        report(96,'整理结果',processed=len(candidates),matched=len(results),excluded=max(0,len(candidates)-len(results)),failed=len(errors))
        result={'results':results[:limit],'search_method':'model','queries':queries,
                'message':f'已判断 {len(candidates)}/{total} 份资料（{len(batches)} 批、{CONCURRENCY} 批并发）；相关性判断 {seconds} 秒{note}。依据正文节选，可能遗漏。'}
        with _cache_lock:
            if len(_cache)>=20:_cache.pop(next(iter(_cache)))
            _cache[key]=(time.monotonic(),copy.deepcopy(result))
        return result
    except InterruptedError:
        raise
    except Exception as error:
        from .llm import ModelRequestError
        detail=str(error) if isinstance(error,ModelRequestError) else '模型未配置、超时或响应无效'
        report(95,'模型请求失败，保留本地结果',fallback=True,failed=1,**local_counts)
        return {'results':local,'search_method':'local_fallback','message':detail+'；本次显示的是本地全文结果，不是模型检索结果。'}
