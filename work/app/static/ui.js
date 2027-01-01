'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let token=sessionStorage.getItem('kb-token')||'', page=1, category='', total=0, readerId=null, blobUrl=null, noticeTimer, requestSerial=0, readerSerial=0;
const statuses={pending:'等待整理',processing:'整理中',stored:'已收录',failed:'处理失败'};
const sources={file:'文件',paste:'笔记',float_window:'快速收集'};
function notice(message){
const box=$('notice');box.replaceChildren(document.createTextNode(message));
const close=document.createElement('button');close.type='button';close.textContent='×';close.setAttribute('aria-label','关闭提示');close.onclick=()=>{clearTimeout(noticeTimer);box.hidden=true;};box.append(close);box.hidden=false;
clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>box.hidden=true,3000);
}
const expiryTimers=new WeakMap();
function expireNotice(container){
clearTimeout(expiryTimers.get(container));
expiryTimers.set(container,setTimeout(()=>{if(container.dataset.busy==='true'){expireNotice(container);return;}container.remove();updateQueueControls();},3000));
}
async function api(path,method='GET',body){const headers={'X-KB-Token':token};if(body && !(body instanceof FormData))headers['Content-Type']='application/json';const res=await fetch('/api/v1'+path,{method,headers,body:body instanceof FormData?body:body?JSON.stringify(body):undefined});const data=await res.json();if(!res.ok||data.code!==200)throw Error(data.msg||'请求失败');return data.data;}
function action(id,fn){$(id).addEventListener('click',()=>Promise.resolve().then(fn).catch(e=>notice(e.message)));}
function navigate(name){if(name==='search')name='library';if(!['capture','library'].includes(name))name='library';$('processingMode').closest('label').style.display=name==='capture'?'':'none';document.querySelectorAll('.page').forEach(x=>x.hidden=x.id!==name);document.querySelectorAll('[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===name));$('breadcrumb').textContent={capture:'收集资料',search:'查找知识',library:'我的文库'}[name];if(name==='library')loadList().catch(e=>notice(e.message));}
document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>location.hash=b.dataset.page);
window.addEventListener('hashchange',()=>navigate(location.hash.slice(1)));
action('goCapture',()=>location.hash='capture');
action('settingsBtn',async()=>{$('token').value=token;$('settings').showModal();await loadModelSettings();await loadPromptEditor();});
action('closeSettings',()=>$('settings').close());
action('saveToken',async()=>{token=$('token').value.trim();sessionStorage.setItem('kb-token',token);await loadTree();await loadList();await health();$('settings').close();notice('连接设置已保存');});
async function health(){const h=await api('/health');const local=h.llm_provider==='mock';$('capability').textContent=local?'本地规则整理 · 不调用模型':'模型辅助：'+h.llm_provider;$('modelInfo').innerHTML=`<p>已收录 <strong>${esc(h.documents)}</strong> 份资料</p><p>分类：${local?'离线主题规则（能力有限）':esc(h.llm_provider)}<br>检索：${h.embedding_mode==='mock'?'本地全文检索与中英文别名':esc(h.embedding_mode)+' 向量与关键词'}</p>`;searchHelp();}
$('pasteText').oninput=()=>{$('charCount').textContent=$('pasteText').value.length+' 字';$('textDuplicate')?.remove();};
$('pasteTitle').oninput=()=>$('textDuplicate')?.remove();
function updateQueueControls(){
$('clearUploadNotices').hidden=!$('uploadQueue').children.length;
$('clearUploadNotices').disabled=!$('uploadQueue').querySelector('[data-busy="false"]');
}
function dismissNotice(container, label='关闭提示'){
expireNotice(container);if(container.querySelector('[data-dismiss]'))return;
const close=document.createElement('button');close.type='button';close.className='quiet';close.dataset.dismiss='true';close.textContent='×';close.setAttribute('aria-label',label);
close.onclick=()=>{if(container.dataset.busy==='true')return;container.remove();updateQueueControls();};container.append(close);
}
action('clearUploadNotices',()=>{$('uploadQueue').querySelectorAll('[data-busy="false"]').forEach(x=>x.remove());updateQueueControls();});
function duplicateActions(container,d,saveAgain){
 const matches=d.matches||[{doc_id:d.doc_id,title:d.title,kind:d.duplicate_kind}];
 const descriptions={contained:'新内容已被以下资料包含',contains:'新内容包含以下已录入资料',text:'内容相同',file:'原文件相同',similar:'内容高度相似，请对比'};
 const info=document.createElement('div');info.className='overlap-info';container.append(info);
 for(const m of matches){const row=document.createElement('div');const desc=document.createElement('p');desc.textContent=(descriptions[m.kind]||'已有资料')+'：《'+m.title+'》';row.append(desc);
  const open=document.createElement('button');open.textContent='查看已有资料';open.onclick=()=>openDoc(m.doc_id).catch(e=>notice(e.message));row.append(open);
  if(m.preview){const preview=document.createElement('details'),label=document.createElement('summary'),text=document.createElement('p');label.textContent='查看内容对比片段（已忽略排版）';text.textContent=m.preview;preview.append(label,text);row.append(preview);}
  if(m.kind==='contains'){const replace=document.createElement('button');replace.textContent='替换这份资料';replace.onclick=()=>run(m);row.append(replace);}
  info.append(row);
 }
 async function run(target){if(!confirm(target?'保存新内容并替换《'+target.title+'》？旧资料将移入回收站。':'仍然保存一份独立资料？'))return;
  container.dataset.busy='true';clearTimeout(expiryTimers.get(container));container.querySelectorAll('button').forEach(b=>b.disabled=true);
  try{await saveAgain(target);await loadTree();await health();}catch(e){notice(e.message);}finally{container.dataset.busy='false';container.querySelectorAll('button').forEach(b=>b.disabled=false);if(container.isConnected)dismissNotice(container);updateQueueControls();}}
 const keep=document.createElement('button');keep.textContent='仍然另存';keep.onclick=()=>run(null);container.append(keep);dismissNotice(container,'忽略');
}
action('saveText',async()=>{
const text=$('pasteText').value.trim();if(!text)return notice('请先填写正文');
const payload={text,title:$('pasteTitle').value,category_path:$('pasteCategory').value};$('saveText').disabled=true;
try{const d=await api('/documents/text','POST',payload);
if(d.created===false){notice('发现重复、包含或相似内容，请查看下方提示；输入已保留');
let box=$('textDuplicate');if(!box){box=document.createElement('div');box.id='textDuplicate';$('saveText').parentElement.after(box);}box.replaceChildren();box.append(document.createTextNode('已有资料：'+d.title+' '));
duplicateActions(box,d,async(target)=>{await api('/documents/text','POST',{...payload,allow_duplicate:true,...(target?{replace_id:target.doc_id,expected_hash:target.expected_hash}:{})});box.remove();if($('pasteText').value.trim()===payload.text){$('pasteText').value='';$('charCount').textContent='0 字';$('pasteTitle').value='';}notice(target?'已替换，原资料可在回收站恢复':'已另存一份独立记录');});return;}
$('textDuplicate')?.remove();$('pasteText').value='';$('pasteTitle').value='';$('charCount').textContent='0 字';notice('文字已保存，后台正在整理');await loadTree();await health();
}finally{$('saveText').disabled=false;}});
async function upload(files){const uploadTitle=$('uploadTitle').value.trim(),uploadCategory=$('uploadCategory').value.trim();for(const file of files){const item=document.createElement('div');item.className='queue-item';item.dataset.busy='true';$('uploadQueue').append(item);updateQueueControls();item.textContent=file.name+' · 正在保存…';
try{if(file.size>5*1024*1024)throw Error('超过 5 MB');
const send=async(force=false,target=null)=>{const form=new FormData();form.append('file',file);if(target){form.append('replace_id',target.doc_id);form.append('expected_hash',target.expected_hash);}if(uploadTitle)form.append('title',uploadTitle);if(uploadCategory)form.append('category_path',uploadCategory);return api('/documents/upload'+(force?'?allow_duplicate=true':''),'POST',form);};
const d=await send();if(d.created===false){item.textContent=file.name+' · '+(d.duplicate_kind==='file'?'相同文件已收录':d.duplicate_kind==='similar'?'发现高度相似正文，请比较后决定是否另存':'发现重复或包含关系，请查看下方提示')+'，未新增。 ';
duplicateActions(item,d,async(target)=>{await send(true,target);item.textContent=file.name+(target?' · 已替换，原资料已移入回收站':' · 已另存，原文件已保留');});
}else item.textContent=file.name+' · 原文件已保存';
}catch(e){item.textContent=file.name+' · '+e.message;item.classList.add('danger');}finally{item.dataset.busy='false';dismissNotice(item);updateQueueControls();}}
$('files').value='';await loadTree();await health();}
$('files').onchange=()=>upload([...$('files').files]).catch(e=>notice(e.message));
$('dropzone').ondragover=e=>{e.preventDefault();$('dropzone').classList.add('drag');};$('dropzone').ondragleave=()=>$('dropzone').classList.remove('drag');$('dropzone').ondrop=e=>{e.preventDefault();$('dropzone').classList.remove('drag');upload([...e.dataTransfer.files]).catch(e=>notice(e.message));};
function card(d,search=false){const button=document.createElement('button');button.className='doc-card';const shortText=String(d.summary||'正在整理摘要，请打开阅读正文').replace(/\s+/g,' ').trim();let snippet=esc(shortText);if(search&&d.matched_terms?.length){const words=[...new Set(d.matched_terms)].sort((a,b)=>b.length-a.length).map(w=>w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));if(words.length){const re=new RegExp('('+words.join('|')+')','gi');/* Highlight text nodes only, never escaped HTML. */const parts=shortText.split(re);snippet=parts.map((s,i)=>i%2?'<mark>'+esc(s)+'</mark>':esc(s)).join('');}}
button.innerHTML=`<div class="doc-meta"><span>${esc(sources[d.source_type]||'资料')} · ${esc(d.category_path||'待分类')}</span><span>${esc(statuses[d.status]||d.status)}</span></div><h3>${esc(d.title)}</h3><p>${snippet}</p><div class="tags">${(Array.isArray(d.tags)?d.tags:[]).map(t=>`<span class="tag">${esc(t)}</span>`).join('')}</div>${search?`<div class="reason">${esc(d.match_reason||'')}${d.partial?' · 部分相关':''}</div>${d.evidence?`<p class="hint">原文依据：${esc(d.evidence)}</p>`:''}`:''}`;button.insertAdjacentHTML('beforeend',`<div class="doc-time">${esc(d.file_type||'')} · 录入于 ${esc(formatTime(d.created_at))}</div>`);button.onclick=()=>openDoc(d.id).catch(e=>notice(e.message));return button;}
function renderCards(container,items,search=false){container.replaceChildren();visibleDocs=items.map(d=>d.id);updateSelection();if(!items.length){container.innerHTML='<div class="empty">'+(search?'没有找到足够相关的资料。<br>试试简短主题词，或切换“扩大范围”。':'这里还没有资料。<br>添加文件或文字，让知识逐渐积累。')+'</div>';return;}for(const d of items){const c=card(d,search);const wrap=document.createElement('div');wrap.className='selectable-card';const check=document.createElement('input');check.type='checkbox';check.checked=selectedDocs.has(d.id);check.setAttribute('aria-label','选择 '+d.title);check.onchange=()=>{if(check.checked)selectedDocs.add(d.id);else selectedDocs.delete(d.id);updateSelection();};wrap.append(check,c);container.append(wrap);}visibleDocs=items.map(d=>d.id);updateSelection();}
async function loadList(){if($('query').value.trim()){if(!searchBusy)$('searchForm').requestSubmit();return;}const serial=++requestSerial;const q=new URLSearchParams({page,size:12});const f=currentFilters();for(const [k,v] of Object.entries(f)){if(v!==null&&v!==''&&k!=='scope')q.set(k,v);}q.set('sort',$('sortOrder').value==='relevance'?'newest':$('sortOrder').value);if(category)q.set('category_path',category);if($('sourceFilter').value)q.set('source_type',$('sourceFilter').value);document.querySelector('.pager').hidden=false;const d=await api('/documents?'+q);if(serial!==requestSerial)return;total=d.total;renderCards($('libraryResults'),d.items);$('listTitle').textContent=(category||'全部资料')+' · '+total;$('pageInfo').textContent=`${page} / ${Math.max(1,Math.ceil(total/12))} 页`;$('prevPage').disabled=page<=1;$('nextPage').disabled=page*12>=total;}
action('prevPage',async()=>{if(page>1){page--;await loadList();}});action('nextPage',async()=>{if(page*12<total){page++;await loadList();}});action('reloadList',async()=>{await loadTree();await loadList();await health();});$('sourceFilter').onchange=()=>{selectedDocs.clear();page=1;loadList().catch(e=>notice(e.message));};
async function selectCategory(path){category=path;$('searchCategory').value=path;refreshCategoryPickers();selectedDocs.clear();page=1;await loadList();document.querySelectorAll('.tree-row').forEach(x=>x.classList.toggle('selected',x.dataset.path===path));}
action('allDocs',()=>selectCategory(''));
async function loadTree(){const d=await api('/categories');const roots=d.items||d.tree||d;const old=$('searchCategory').value;$('searchCategory').innerHTML='<option value="">所有分类</option>';$('tree').replaceChildren();function count(n){return (n.doc_count||0)+(n.children||[]).reduce((s,c)=>s+count(c),0);}function node(n){const wrap=document.createElement('div'),row=document.createElement('div');row.className='tree-row';row.dataset.path=n.path;row.classList.toggle('selected',n.path===category);const expand=document.createElement('button');expand.textContent=n.children?.length?'▾':'·';expand.setAttribute('aria-label','展开或收起 '+n.name);const choose=document.createElement('button');choose.className='cat-select';choose.textContent=n.name+' ('+count(n)+')';choose.onclick=()=>selectCategory(n.path).catch(e=>notice(e.message));const edit=document.createElement('button');edit.className='tree-edit';edit.textContent='⋯';edit.setAttribute('aria-label','管理 '+n.name);edit.onclick=()=>editCategory(n).catch(e=>notice(e.message));row.append(expand,choose,edit);if(n.path==='未分类'){const auto=document.createElement('button');auto.textContent='一键分类';auto.className='tree-edit';auto.onclick=()=>$('classifyUnclassified').click();row.append(auto);}else{const remove=document.createElement('button');remove.textContent='删除';remove.className='tree-delete';remove.setAttribute('aria-label','删除分类 '+n.path);remove.onclick=()=>deleteCategory(n).catch(e=>notice(e.message));row.append(remove);}wrap.append(row);const option=document.createElement('option');option.value=n.path;option.textContent=n.path;$('searchCategory').append(option);const children=document.createElement('div');children.className='tree-children';for(const c of n.children||[])children.append(node(c));wrap.append(children);expand.onclick=()=>{children.hidden=!children.hidden;expand.textContent=children.hidden?'▸':'▾';expand.setAttribute('aria-expanded',String(!children.hidden));};return wrap;}for(const n of roots)$('tree').append(node(n));$('searchCategory').value=category;syncCategoryChoices();filterCategoryTree();}
async function deleteCategory(n){
 if(!confirm('确认删除「'+n.path+'」及其全部子分类？文献与原文件不会删除，均会移入“未分类”，稍后可一键分类。'))return;
 const result=await api('/categories/'+n.id,'DELETE');
 if(category===n.path||category.startsWith(n.path+'/')){category='未分类';page=1;}
 await loadTree();await loadList();notice('分类已删除，'+result.moved_documents+' 份资料移入未分类');
}
async function editCategory(n){const choice=prompt('分类：'+n.path+'\n输入新名称可重命名，删除请使用右侧“删除”按钮。',n.name);if(choice===null||choice===n.name)return;if(choice==='/删除')return deleteCategory(n);await api('/categories/'+n.id,'PATCH',{name:choice});if(category===n.path||category.startsWith(n.path+'/'))category='';await loadTree();await loadList();}
action('newCategory',async()=>{const path=prompt('输入分类路径，例如：研究/信息检索');if(!path?.trim())return;await api('/categories','POST',{path:path.trim()});await loadTree();$('moveTarget').value=path.trim();refreshCategoryPickers();category='';page=1;location.hash='library';await loadList();notice('分类已创建，可勾选现有资料并移入该分类');});
let searchSerial=0, searchBusy=false,activeJob=null,lastResults=[];
function searchHelp(){const model=$('searchMethod').value==='model';$('searchHint').textContent=model?'AI 语义检索：按文意判断；严格匹配显示直接相关，扩大范围包含补充相关。标题和明确的文件格式查找由本地完成。其余查询会向选定模型发送候选正文节选，完成后一次展示结果。':'本地全文：匹配标题、摘要、分类、标签和正文；格式按文件属性筛选；没有原文件信息的旧资料无法确定格式。严格匹配要求命中至少75%的概念，扩大范围命中任一概念即可。';}
$('searchMethod').onchange=()=>{++searchSerial;searchHelp();$('searchStatus').textContent='';$('searchProgressPanel').hidden=true;$('libraryResults').replaceChildren();if(!$('query').value.trim())loadList().catch(e=>notice(e.message));};
function showSearchProgress(job){
 $('searchProgressPanel').hidden=false;$('searchProgress').value=job.percent;$('searchPercent').textContent=job.percent+'%';
 const elapsed=Math.max(0,Math.floor(Date.now()/1000-job.started));$('searchStage').textContent=job.stage+' · '+elapsed+'秒';
 $('searchCounts').textContent=`候选 ${job.total} · 已检查 ${job.processed}/${job.total} · 匹配 ${job.matched} · 未纳入 ${job.excluded} · 异常 ${job.failed}`+(job.returned!==undefined?` · 展示 ${job.returned}`:'')+(job.fallback?' · 已回退本地':'');
 $('searchTrace').replaceChildren();for(const item of job.trace||[]){const li=document.createElement('li');li.textContent=`${item.elapsed}秒 · ${item.percent}% · ${item.stage}`;$('searchTrace').append(li);}
}
function formatTime(value){return value?new Date(value*1000).toLocaleString('zh-CN',{hour12:false}):'时间未知';}
function currentFilters(){return {category_path:category||null,source_type:$('sourceFilter').value||null,file_type:$('formatFilter').value||null,scope:$('searchScope').value,time_from:$('dateFrom').value?new Date($('dateFrom').value+'T00:00:00').getTime()/1000:null,time_to:$('dateTo').value?new Date($('dateTo').value+'T23:59:59').getTime()/1000:null};}
function displaySearch(items){lastResults=items;const list=[...items];const sort=$('sortOrder').value;if(sort==='newest')list.sort((a,b)=>(b.created_at||0)-(a.created_at||0));if(sort==='oldest')list.sort((a,b)=>(a.created_at||0)-(b.created_at||0));if(sort==='updated')list.sort((a,b)=>(b.updated_at||b.created_at||0)-(a.updated_at||a.created_at||0));renderCards($('libraryResults'),list,true);$('listTitle').textContent='检索结果 · '+list.length;}
$('searchForm').onsubmit=async e=>{
 e.preventDefault();if(searchBusy)return;if(!$('query').value.trim()){$('searchProgressPanel').hidden=true;$('searchStatus').textContent='';return loadList();}
 const serial=++searchSerial;++requestSerial;searchBusy=true;selectedDocs.clear();$('cancelSearch').hidden=false;document.querySelector('.pager').hidden=true;
 const controls=[$('searchForm').querySelector('button'),$('searchMethod'),$('searchMode'),$('searchCategory'),$('query'),$('formatFilter'),$('sourceFilter'),$('searchScope'),$('dateFrom'),$('dateTo'),$('selectPage'),$('moveSelected'),$('deleteSelected'),$('pickExisting')];controls.forEach(x=>x.disabled=true);
 $('libraryResults').replaceChildren();$('listTitle').textContent='正在检索，尚无最终结果';updateSelection();$('searchStatus').textContent='正在检索，完成后显示最终结果…';$('searchProgressPanel').hidden=true;
 try{
  let job=await api('/search/jobs','POST',{query:$('query').value,limit:100,method:$('searchMethod').value,mode:$('searchMode').value,filters:currentFilters()});activeJob=job.job_id;
  const started=Date.now();let failures=0;
  while(serial===searchSerial){showSearchProgress(job);
   if(job.state==='done'){const d=job.result;selectedDocs.clear();displaySearch(d.results);$('searchStatus').textContent=d.message||'检索完成';break;}
   if(job.state==='cancelled'){$('searchStatus').textContent=job.stage;break;}
   if(job.state==='failed')throw Error(job.stage);
   if(Date.now()-started>300000){await api('/search/jobs/'+job.job_id+'/cancel','POST');throw Error('等待过久，已取消后续处理，请重试或使用本地检索');}
   await new Promise(resolve=>setTimeout(resolve,500));try{job=await api('/search/jobs/'+job.job_id);failures=0;}catch(err){if(++failures>=3)throw err;}
  }
 }catch(err){$('searchStatus').textContent=err.message;}
 finally{activeJob=null;searchBusy=false;$('cancelSearch').hidden=true;controls.forEach(x=>x.disabled=false);updateSelection();}
};
action('cancelSearch',async()=>{if(activeJob){await api('/search/jobs/'+activeJob+'/cancel','POST');notice('已取消后续处理，已发出的模型请求可能仍计费');}});
action('clearQuery',async()=>{if(searchBusy)return notice('请先取消当前检索');$('query').value='';$('treeFilter').value='';category='';for(const id of ['sourceFilter','formatFilter','searchCategory','dateFrom','dateTo','moveTarget'])$(id).value='';$('searchScope').value='all';$('sortOrder').value='relevance';lastResults=[];await loadTree();$('searchStatus').textContent='';$('searchProgressPanel').hidden=true;document.querySelector('.pager').hidden=false;page=1;selectedDocs.clear();await loadList();});
$('searchCategory').onchange=()=>selectCategory($('searchCategory').value).catch(e=>notice(e.message));
for(const id of ['formatFilter','searchScope','dateFrom','dateTo'])$(id).onchange=()=>{selectedDocs.clear();page=1;loadList().catch(e=>notice(e.message));};
$('sortOrder').onchange=()=>{if($('query').value.trim()&&lastResults.length)displaySearch(lastResults);else loadList().catch(e=>notice(e.message));};
searchHelp();
function excelColumn(index){let result='';for(let n=index+1;n>0;n=Math.floor((n-1)/26))result=String.fromCharCode(65+(n-1)%26)+result;return result;}
function renderNote(text){
let inCode=false,code=[],out=[];
for(const line of String(text||'').split('\n')){
 if(/^\s*```/.test(line)){if(inCode){out.push('<pre class="code-block"><code>'+esc(code.join('\n'))+'</code></pre>');code=[];}inCode=!inCode;continue;}
 if(inCode){code.push(line);continue;}
 let safe=esc(line).replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/`([^`]+)`/g,'<code>$1</code>');
 const heading=/^(#{1,6})\s+(.*)$/.exec(line);
 if(heading)out.push('<h'+heading[1].length+'>'+esc(heading[2])+'</h'+heading[1].length+'>');
 else if(line.trim())out.push('<p>'+safe+'</p>');
}
if(code.length)out.push('<pre class="code-block"><code>'+esc(code.join('\n'))+'</code></pre>');
return '<article class="note-document">'+out.join('')+'</article>';
}
function releaseBlob(){if(blobUrl){URL.revokeObjectURL(blobUrl);blobUrl=null;}}
$('reader').addEventListener('close',()=>{readerSerial++;releaseBlob();readerId=null;});action('closeReader',async()=>{if(await settleDraft())$('reader').close();});$('reader').addEventListener('cancel',e=>{e.preventDefault();settleDraft().then(ok=>{if(ok)$('reader').close();}).catch(e=>notice(e.message));});
async function openDoc(id){if(!await settleDraft())return;const serial=++readerSerial;const d=await api('/documents/'+id);if(serial!==readerSerial)return;readerId=id;releaseBlob();$('readerContent').innerHTML=`<h2>${esc(d.title)}</h2><p class="hint">${esc(d.category_path||'待分类')} · ${esc(statuses[d.status]||d.status)}${d.error_message?' · '+esc(d.error_message):''}</p><div class="reader-grid"><div class="reader-body"><div class="tabs"><button id="viewOriginal" ${d.original?'':'disabled'}>原文件</button><button id="viewText">提取文字</button>${d.original?'<button id="downloadOriginal">下载原文件 ↓</button>':''}</div><div id="preview"></div></div><aside class="reader-form"><h3>资料信息</h3><label>标题<input id="editTitle" value="${esc(d.title)}"></label><label>分类路径<input id="editCategory" value="${esc(d.category_path||'')}"></label><label>标签（逗号分隔）<input id="editTags" value="${esc(d.tags||'')}"></label><button id="saveMetadata" class="primary">保存整理</button><button id="reanalyze">重新分析自动信息</button><p class="hint">保留已手工修改的分类和标签。旧文件不会自动恢复原件。</p><button id="deleteDoc" class="danger">删除这份资料</button></aside></div>`;
if(!$('reader').open)$('reader').showModal();installBodyEditor(d);
const showText=()=>{releaseBlob();$('preview').innerHTML=(d.source_type==='file'&&!d.original?'<p class="hint">旧记录仅保留了提取文字。新上传的文件会保留原件。</p>':'')+renderNote(draft?.id===id?draft.original:d.clean_text);};
action('viewText',showText);
async function originalBlob(){const response=await fetch('/api/v1/documents/'+id+'/original',{headers:{'X-KB-Token':token}});if(!response.ok)throw Error('原文件读取失败');return response.blob();}
async function showOriginal(){releaseBlob();if(d.original.mime==='application/pdf'){const b=await originalBlob();if(readerId!==id||serial!==readerSerial)return;blobUrl=URL.createObjectURL(b);$('preview').innerHTML='<iframe title="PDF 原文件阅读器"></iframe>';$('preview').firstElementChild.src=blobUrl;}else if(d.original.filename.toLowerCase().endsWith('.xlsx')){const data=await api('/documents/'+id+'/sheets');if(readerId!==id||serial!==readerSerial)return;$('preview').innerHTML='<p class="hint">数据预览保留工作表与单元格；完整样式、图片和图表请下载原文件阅读。每张表最多显示 200 行、40 列，最多 20 张表。</p><select id="sheetSelect" aria-label="选择工作表"></select><div id="sheetTable" class="sheet"></div>';data.sheets.forEach((s,i)=>{const o=document.createElement('option');o.value=i;o.textContent=s.name;$('sheetSelect').append(o);});function renderSheet(){const s=data.sheets[Number($('sheetSelect').value)];$('sheetTable').innerHTML=s?'<table><thead><tr><th>行</th>'+Array.from({length:Math.max(0,...s.rows.map(r=>r.length))},(_,i)=>'<th>'+excelColumn(i)+'</th>').join('')+'</tr></thead><tbody>'+s.rows.map((r,i)=>'<tr><th>'+(i+1)+'</th>'+r.map(v=>'<td>'+esc(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table>':'';}$('sheetSelect').onchange=renderSheet;renderSheet();}else if(d.original.filename.toLowerCase().endsWith('.docx')){const data=await api('/documents/'+id+'/preview');if(readerId!==id||serial!==readerSerial)return;$('preview').innerHTML='<p class="hint">'+esc(data.note)+'</p><article class="office-document">'+data.html+'</article>';}else{showText();}}
if(d.original){action('viewOriginal',showOriginal);action('downloadOriginal',async()=>{const b=await originalBlob(),u=URL.createObjectURL(b),a=document.createElement('a');a.href=u;a.download=d.original.filename;a.click();setTimeout(()=>URL.revokeObjectURL(u),30000);});try{await showOriginal();}catch(e){showText();notice(e.message);}}else showText();
action('saveMetadata',async()=>{if(!await settleDraft())return;await api('/documents/'+id,'PATCH',{title:$('editTitle').value,category_path:$('editCategory').value||undefined,tags:$('editTags').value.split(/[,，]/).map(x=>x.trim()).filter(Boolean)});notice('已保存');await loadTree();await loadList();await openDoc(id);});
action('reanalyze',async()=>{if(!await settleDraft())return;if(!confirm('重新生成摘要、自动分类、标签与检索索引？手工修正会保留；配置云模型时会发送文档节选。'))return;$('reanalyze').disabled=true;$('reanalyze').textContent='分析中…';try{const r=await api('/documents/'+id+'/reprocess?refresh=true','POST');notice(r.status==='stored'?'分析完成':'处理未完成：'+r.error_message);await loadTree();await loadList();if(readerId===id)await openDoc(id);}finally{if($('reanalyze'))$('reanalyze').disabled=false;}});
action('deleteDoc',async()=>{if(!await settleDraft())return;if(!confirm('将这份资料移入回收站？可以恢复。'))return;await api('/documents/'+id,'DELETE');$('reader').close();selectedDocs.delete(id);await loadTree();await loadList();notice('资料已移入回收站');});}


const selectedDocs=new Set();let visibleDocs=[],draft=null,settling=null;
function updateSelection(){ $('selectionCount').textContent='已选 '+selectedDocs.size+' 份';$('moveSelected').disabled=searchBusy||!selectedDocs.size;$('deleteSelected').disabled=searchBusy||!selectedDocs.size; }
function syncCategoryChoices(){
 const paths=[...$('searchCategory').options].map(x=>x.value).filter(Boolean),previous=$('moveTarget').value;
 $('categoryOptions').replaceChildren();$('moveTarget').innerHTML='<option value="">选择目标分类</option>';
 for(const path of paths){for(const id of ['categoryOptions','moveTarget']){const o=document.createElement('option');o.value=path;o.textContent=path;$(id).append(o);}}
 $('moveTarget').value=previous;refreshCategoryPickers();
}
action('selectPage',()=>{visibleDocs.forEach(id=>selectedDocs.add(id));document.querySelectorAll('.selectable-card input[type=checkbox]').forEach(x=>x.checked=true);updateSelection();});
action('clearSelection',()=>{selectedDocs.clear();document.querySelectorAll('.selectable-card input[type=checkbox]').forEach(x=>x.checked=false);updateSelection();});
action('moveSelected',async()=>{const target=$('moveTarget').value;if(!target)return notice('请选择目标分类');if(!confirm('将选中的 '+selectedDocs.size+' 份资料移入「'+target+'」？每份资料使用一个主分类。'))return;const d=await api('/library/move','POST',{doc_ids:[...selectedDocs],category_path:target});selectedDocs.clear();await loadTree();await loadList();notice('已归类 '+d.moved+' 份资料');});
action('pickExisting',async()=>{if(!category)return notice('请先点击左侧目标分类');$('moveTarget').value=category;await selectCategory('');notice('勾选要加入的资料，然后点击“移入分类”');});
function isDirty(){return draft&&$('bodyEditor')&&$('bodyEditor').value!==draft.original;}
function installBodyEditor(d){
 draft=null;if(!['paste','float_window'].includes(d.source_type))return;
 draft={id:d.id,hash:d.content_hash,original:d.clean_text||''};
 const button=document.createElement('button');button.textContent='编辑正文';button.id='editBody';$('viewText').after(button);
 const area=document.createElement('div');area.id='bodyEditArea';area.hidden=true;
 area.innerHTML='<p class="hint">退出阅读时确认是否保存。保存后将重新整理摘要与检索索引。</p><textarea id="bodyEditor" aria-label="编辑正文"></textarea><button id="saveBodyNow" class="primary">保存正文</button>';
 $('preview').after(area);$('bodyEditor').value=d.clean_text||'';
 button.onclick=()=>{area.hidden=!area.hidden;$('preview').hidden=!area.hidden;button.textContent=area.hidden?'编辑正文':'返回阅读';};
 $('saveBodyNow').onclick=()=>settleDraft().catch(e=>notice(e.message));
}
function settleDraft(){
 if(settling)return settling;if(!isDirty())return Promise.resolve(true);
 settling=new Promise(resolve=>{
  const dialog=$('saveChanges');$('bodySaveError').textContent='';dialog.showModal();
  const done=value=>{dialog.close();settling=null;resolve(value);};
  $('saveBodyYes').onclick=async()=>{
   for(const id of ['saveBodyYes','saveBodyNo','saveBodyCancel'])$(id).disabled=true;
   try{const text=$('bodyEditor').value;const result=await api('/documents/'+draft.id+'/body','PATCH',{text,expected_hash:draft.hash});draft.hash=result.content_hash;draft.original=text;$('preview').innerHTML=renderNote(text);notice('正文已保存，摘要与索引正在更新');done(true);loadList().catch(e=>notice(e.message));}
   catch(e){$('bodySaveError').textContent=e.message+'；草稿已保留。';}
   finally{for(const id of ['saveBodyYes','saveBodyNo','saveBodyCancel'])$(id).disabled=false;}
  };
  $('saveBodyNo').onclick=()=>{$('bodyEditor').value=draft.original;done(true);};
  $('saveBodyCancel').onclick=()=>done(false);
  dialog.oncancel=e=>{e.preventDefault();if(!$('saveBodyYes').disabled)done(false);};
 });return settling;
}
window.addEventListener('beforeunload',e=>{if(isDirty()){e.preventDefault();e.returnValue='';}});
const originalHealth=health;
health=async()=>{await originalHealth();const s=await api('/settings/processing');$('processingMode').value=s.mode;$('processingMode').dataset.current=s.mode;};
$('processingMode').onchange=async()=>{
 const select=$('processingMode'),previous=select.dataset.current||'offline',value=select.value;
 if(value==='online'&&!confirm('模型辅助会将新录入或主动重新分析的资料节选发送给所配置的模型服务。共用现有文库，是否启用？')){select.value=previous;return;}
 select.disabled=true;try{await api('/settings/processing','PUT',{mode:value});await health();notice(value==='offline'?'已切回本地规则；已发出的模型请求可能仍在完成':'已启用模型辅助；原有资料不会自动重新分析');}catch(e){select.value=previous;notice(e.message);}finally{select.disabled=false;}
};
let classificationTimer;
async function classificationStatus(){
 const s=await api('/library/classification-status');$('classifyUnclassified').disabled=s.running;
 $('classificationProgress').textContent=s.total?`已处理 ${s.done}/${s.total} · 已分类 ${s.classified} · 仍未分类 ${s.unclassified} · 失败 ${s.failed} · 跳过 ${s.skipped}`:'';
 clearTimeout(classificationTimer);
 if(s.running)classificationTimer=setTimeout(()=>classificationStatus().catch(e=>notice(e.message)),2000);
 else if(s.total){await loadTree();if(location.hash==='#library')await loadList();}
}
action('classifyUnclassified',async()=>{
 const mode=$('processingMode').value;
 if(!confirm('按当前'+(mode==='online'?'模型辅助':'本地规则')+'模式整理全部未分类资料？已归入其他分类的资料不受影响。'+(mode==='online'?'相关文档节选会发送给已配置的模型服务。':'')))return;
 $('classifyUnclassified').disabled=true;
 try{const s=await api('/library/classify-unclassified','POST');notice(s.total?'一键分类已开始':'目前没有未分类资料');await classificationStatus();}catch(e){$('classifyUnclassified').disabled=false;throw e;}
});

let savedProfiles=[],promptHistory=[],environmentAvailable=false,environmentProvider='';
function pick(select,value,fallback){select.value=value;if(select.value!==value)select.value=[...select.options].some(o=>o.value===fallback)?fallback:(select.options[0]?.value||'');}
function profileStatus(text,error=false){const e=$('profileStatus');e.hidden=false;e.textContent=text;e.classList.toggle('error',error);}
function refreshConnectionControls(){
 for(const purpose of ['organize','search']){
  const profile=savedProfiles.find(p=>p.id===$(purpose+'Profile').value);
  const provider=profile?profile.provider:environmentProvider;
  $(purpose+'Effort').disabled=!(profile||environmentAvailable);
  const modelSelect=$(purpose+'Model');modelSelect.disabled=!(profile||environmentAvailable)||provider!=='deepseek';
  if(modelSelect.disabled)modelSelect.value='';
 }
 $('activateProfiles').disabled=!($('organizeProfile').value||$('searchProfile').value||environmentAvailable);
 $('deleteProfile').disabled=!$('profileList').value;
 $('checkProfile').disabled=!$('profileList').value;
}
async function loadModelSettings(){
 const data=await api('/settings/models');savedProfiles=data.profiles;const env=data.environment;environmentAvailable=!!env?.configured;environmentProvider=env?.provider||'';
 $('environmentProfile').textContent=environmentAvailable?'检测到本机已有连接：'+env.provider+' / '+env.model+'（尚未检查连通性）。可以继续使用，也可以添加新的连接。':savedProfiles.length?'请选择已保存连接，分配给文档整理和检索后应用。':'欢迎使用！当前可直接使用本地分类和检索，无需 API。需要模型辅助时，在下面添加连接即可；尚未配置的任务不会获得模型能力。';
 const previous=$('profileList').value;
 for(const id of ['profileList','organizeProfile','searchProfile']){const select=$(id);select.replaceChildren();const base=document.createElement('option');base.value='';base.textContent=id==='profileList'?'（新建连接）':environmentAvailable?'使用本机已有连接':'尚未配置模型连接';if(id==='profileList')base.hidden=true;select.append(base);for(const p of savedProfiles){const o=document.createElement('option');o.value=p.id;o.textContent=p.name;select.append(o);}}
 const preferred=data.active.organize||data.active.search;
 $('profileList').value=savedProfiles.some(p=>p.id===previous)?previous:(savedProfiles.some(p=>p.id===preferred)?preferred:(savedProfiles[0]?.id||''));
 $('organizeProfile').value=data.active.organize||'';$('searchProfile').value=data.active.search||'';
 pick($('organizeEffort'),data.active.organize_effort,'high');pick($('searchEffort'),data.active.search_effort,'fast');$('organizeModel').value=data.active.organize_model||'';$('searchModel').value=data.active.search_model||'';fillProfile();
}
function fillProfile(){const p=savedProfiles.find(p=>p.id===$('profileList').value);$('profileName').value=p?.name||'';$('profileProvider').value=p?.provider||'deepseek';$('profileUrl').value=p?.base_url||'https://api.deepseek.com';$('profileModel').value=p?.model||'deepseek-flash';$('profileNetwork').value=p?.network_mode||'auto';$('profileKey').value='';$('profileKey').placeholder=p?.has_key?'API Key 已保存；不更换请留空':'填写服务商提供的 API Key';syncModelPreset();refreshConnectionControls();$('profileStatus').hidden=true;}
function profileAction(id,fn){action(id,async()=>{const button=$(id);button.disabled=true;try{await fn();}catch(e){profileStatus(e.message||'操作失败，请重试',true);}finally{button.disabled=false;refreshConnectionControls();}});}
 $('profileList').onchange=fillProfile;
 for(const id of ['organizeProfile','searchProfile'])$(id).onchange=refreshConnectionControls;
profileAction('saveProfile',async()=>{
 profileStatus('正在保存连接…');
 const saved=await api('/settings/models','POST',{id:$('profileList').value||undefined,name:$('profileName').value,provider:$('profileProvider').value,base_url:$('profileUrl').value,model:$('profileModel').value,network_mode:$('profileNetwork').value,api_key:$('profileKey').value});
 $('profileKey').value='';await loadModelSettings();
 if(saved.saved_id){$('profileList').value=saved.saved_id;fillProfile();}
 if(!$('organizeProfile').value)$('organizeProfile').value=saved.saved_id||'';
 if(!$('searchProfile').value)$('searchProfile').value=saved.saved_id||'';
 const now=savedProfiles.find(x=>x.id===saved.saved_id);refreshConnectionControls();
 profileStatus('已保存：'+(now?now.name+' · '+now.model:'')+'。改过连接或强度后，请点“应用连接与思考设置”才会生效。');
});
profileAction('activateProfiles',async()=>{await api('/settings/models/active','PUT',{organize:$('organizeProfile').value,search:$('searchProfile').value,organize_effort:$('organizeEffort').value,search_effort:$('searchEffort').value,organize_model:$('organizeModel').value,search_model:$('searchModel').value});await health();profileStatus('已应用。后续模型辅助任务使用所选连接；本地模式不会调用 API。');});
profileAction('checkProfile',async()=>{const id=$('profileList').value;if(!id)return;if(!confirm('发送一条不含文档的测试消息？可能产生少量费用。'))return;const label=$('profileName').value||id;profileStatus('正在检查已保存连接…');const r=await api('/settings/models/'+id+'/check','POST');
 if($('profileList').value===id){$('profileList').value='';fillProfile();$('profileKey').value='';refreshConnectionControls();}
 profileStatus('“'+label+'”连接检查成功，用时 '+r.seconds+' 秒。已回到新建连接；要再编辑它，请在上方“已保存连接”里选回来。');});
profileAction('newProfile',async()=>{$('profileList').value='';fillProfile();$('profileKey').value='';$('profileName').value='';$('profileUrl').value='https://api.deepseek.com';$('profileModel').value='deepseek-flash';syncModelPreset();refreshConnectionControls();profileStatus('正在新建连接：填写服务商、接口地址、模型和 API Key，然后点“保存连接”。');});
profileAction('deleteProfile',async()=>{const id=$('profileList').value;if(!id||!confirm('删除这套模型连接？'))return;await api('/settings/models/'+id,'DELETE');await loadModelSettings();await health();profileStatus('连接已删除。');});
async function loadPromptEditor(){const d=await api('/settings/prompts/'+$('promptName').value);$('promptText').value=d.text;promptHistory=d.history;$('promptHistory').replaceChildren();d.history.forEach((v,i)=>{const o=document.createElement('option');o.value=i;o.textContent=formatTime(v.at);$('promptHistory').append(o);});}
$('promptName').onchange=()=>loadPromptEditor().catch(e=>notice(e.message));
action('savePrompt',async()=>{await api('/settings/prompts/'+$('promptName').value,'PUT',{text:$('promptText').value});await loadPromptEditor();notice('提示词已保存，仅影响后续模型请求');});
action('resetPrompt',async()=>{if(!confirm('恢复这项任务的默认提示词？当前版本将保留在历史中。'))return;await api('/settings/prompts/'+$('promptName').value,'PUT',{reset:true});await loadPromptEditor();});
action('loadPromptHistory',()=>{const p=promptHistory[Number($('promptHistory').value)];if(p){$('promptText').value=p.text;notice('已载入草稿，点击保存后生效');}});
let trashSnapshot=[];
async function loadTrash(){const d=await api('/trash');trashSnapshot=d.items.map(x=>x.id);$('emptyTrash').disabled=!trashSnapshot.length;$('trashCount').textContent='共 '+trashSnapshot.length+' 份';$('trashItems').replaceChildren();if(!d.items.length)$('trashItems').textContent='回收站为空';for(const item of d.items){const row=document.createElement('article'),title=document.createElement('p');title.textContent=item.title+' · 删除于 '+formatTime(item.deleted_at);const restore=document.createElement('button'),purge=document.createElement('button');restore.textContent='恢复';purge.textContent='永久删除';purge.className='danger';restore.onclick=async()=>{try{await api('/trash/'+item.id+'/restore','POST');await loadTrash();await loadTree();await loadList();notice('已恢复，未调用模型');}catch(e){notice(e.message);}};purge.onclick=async()=>{if(!confirm('永久删除《'+item.title+'》及原文件？此操作不可撤销。'))return;try{await api('/trash/'+item.id,'DELETE');await loadTrash();}catch(e){notice(e.message);}};row.append(title,restore,purge);$('trashItems').append(row);}}
action('trashBtn',async()=>{$('trashDialog').showModal();await loadTrash();});action('closeTrash',()=>$('trashDialog').close());
navigate(location.hash.slice(1));Promise.all([loadTree(),health(),classificationStatus()]).catch(e=>notice(e.message));


action('deleteSelected',async()=>{if(searchBusy||!selectedDocs.size)return;const ids=[...selectedDocs];if(!confirm('将所选 '+ids.length+' 份资料移到本软件回收站？可在回收站恢复。'))return;const d=await api('/library/delete','POST',{doc_ids:ids});selectedDocs.clear();await loadTree();await loadList();notice('已移入本软件回收站 '+d.deleted+' 份');});
for(const id of ['pasteTitle','pasteCategory','pasteText'])$(id).addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();if(!e.repeat&&!$('saveText').disabled)$('saveText').click();}});

action('emptyTrash',async()=>{const ids=[...trashSnapshot];if(!ids.length)return;if(!confirm('永久删除回收站当前显示的 '+ids.length+' 份资料及其中原文件？删除后无法恢复，文库中的正常资料不受影响。'))return;$('emptyTrash').disabled=true;try{const result=await api('/trash/empty','POST',{ids,confirmed:true});await loadTrash();notice('已永久删除 '+result.deleted+' 份回收记录');}finally{$('emptyTrash').disabled=!trashSnapshot.length;}});

// Searchable category controls keep the original select as the source of truth.
const categoryPickers=[];
function refreshCategoryPickers(){for(const p of categoryPickers)p.refresh();}
function setupCategoryPicker(id){
 const select=$(id),wrap=document.createElement('span'),trigger=document.createElement('button');
 wrap.className='category-picker';trigger.type='button';trigger.className='category-picker-trigger';trigger.setAttribute('aria-haspopup','dialog');trigger.setAttribute('aria-expanded','false');
 select.before(wrap);wrap.append(select,trigger);select.hidden=true;
 const popup=document.createElement('div');popup.className='category-popup';popup.hidden=true;popup.setAttribute('role','dialog');popup.setAttribute('aria-label','查找并选择分类');
 const input=document.createElement('input');input.type='search';input.placeholder='输入分类名称或路径';input.setAttribute('aria-label','筛选分类');
 const list=document.createElement('div');list.className='category-popup-list';popup.append(input,list);document.body.append(popup);
 function close(){popup.hidden=true;trigger.setAttribute('aria-expanded','false');}
 function position(){const r=trigger.getBoundingClientRect(),width=Math.min(360,innerWidth-24);popup.style.width=width+'px';popup.style.left=Math.max(12,Math.min(r.left,innerWidth-width-12))+'px';const below=innerHeight-r.bottom-12;popup.style.top=(below>=260?r.bottom+6:Math.max(12,r.top-300))+'px';popup.style.maxHeight=Math.min(300,innerHeight-24)+'px';}
 function render(){list.replaceChildren();const terms=input.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);for(const o of select.options){if(terms.length&&!terms.every(t=>o.textContent.toLocaleLowerCase().includes(t)))continue;const b=document.createElement('button');b.type='button';b.textContent=o.textContent;b.className=o.value===select.value?'chosen':'';b.disabled=o.disabled;b.onclick=()=>{select.value=o.value;select.dispatchEvent(new Event('change',{bubbles:true}));refresh();close();trigger.focus();};list.append(b);}if(!list.children.length){const e=document.createElement('p');e.textContent='没有匹配的分类';list.append(e);}}
 function refresh(){trigger.textContent=(select.selectedOptions[0]?.textContent||'选择分类')+' ▾';trigger.disabled=select.disabled;if(select.disabled)close();if(!popup.hidden)render();}
 trigger.onclick=()=>{if(!popup.hidden){close();return;}document.querySelectorAll('.category-popup').forEach(x=>x.hidden=true);input.value='';popup.hidden=false;trigger.setAttribute('aria-expanded','true');render();position();input.focus();};
 input.oninput=render;popup.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();close();trigger.focus();}if(e.key==='ArrowDown'&&e.target===input){e.preventDefault();list.querySelector('button')?.focus();}};
 document.addEventListener('pointerdown',e=>{if(!popup.contains(e.target)&&!wrap.contains(e.target))close();});window.addEventListener('resize',close);window.addEventListener('scroll',e=>{if(!popup.contains(e.target))close();},true);
 new MutationObserver(refresh).observe(select,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled']});select.addEventListener('change',refresh);categoryPickers.push({refresh});refresh();
}
function filterCategoryTree(){
 const q=$('treeFilter').value.trim().toLocaleLowerCase(),terms=q.split(/\s+/).filter(Boolean);
 function visit(w){const row=w.querySelector(':scope > .tree-row'),children=w.querySelector(':scope > .tree-children');if(!row)return false;const own=terms.every(t=>row.dataset.path.toLocaleLowerCase().includes(t));let child=false;for(const c of children?.children||[])child=visit(c)||child;w.hidden=!(own||child);if(children&&q)children.hidden=false;return own||child;}
 let any=false;for(const w of $('tree').children)any=visit(w)||any;$('treeEmpty').hidden=any||!q;
}
$('treeFilter').addEventListener('input',filterCategoryTree);
setupCategoryPicker('searchCategory');setupCategoryPicker('moveTarget');

function syncModelPreset(){
 const id=$('profileModel').value,official=$('profileProvider').value==='deepseek';
 $('modelPreset').options[0].hidden=!official;$('modelPreset').options[1].hidden=!official;
 $('modelPreset').value=official&&['deepseek-flash','deepseek-v4-pro'].includes(id)?id:'custom';
 $('customModelLabel').hidden=$('modelPreset').value!=='custom';
 $('modelIdHint').textContent=$('modelPreset').value==='custom'?'请填写当前服务商真实提供的模型 ID，不能只填写产品宣传名称。':'实际 API 模型 ID：'+id+'。保存后才会更新这套连接。';
}
$('modelPreset').onchange=()=>{const v=$('modelPreset').value;if(v==='custom'){$('customModelLabel').hidden=false;$('modelIdHint').textContent='填写服务商提供的模型 ID，保存连接后生效。';$('profileModel').focus();}else{$('profileModel').value=v;syncModelPreset();}};
$('profileProvider').addEventListener('change',syncModelPreset);
