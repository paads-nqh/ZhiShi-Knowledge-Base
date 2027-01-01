"""New-ingest metadata and recoverable deletion. No historical backfill."""
import base64
import json
import time
import re
from pathlib import Path
from . import db, manage

FORMATS = {'pdf':'PDF','docx':'WORD','xlsx':'EXCEL','txt':'TXT','md':'MARKDOWN'}

def record(conn, doc_id, filename=None):
    kind=FORMATS.get(Path(filename).suffix.lower().lstrip('.'),'OTHER') if filename else 'TXT'
    conn.execute('INSERT OR REPLACE INTO document_files(doc_id,file_type,filename) VALUES(?,?,?)',
                 (doc_id,kind,filename or ''))

def format_condition(value, id_column='d.id'):
    if not value:return '',[]
    if value not in set(FORMATS.values()) | {'OTHER'}:raise ValueError('未知文档格式')
    return file_type_expression(id_column)+'=?',[value]

def encode(value):
    if isinstance(value,bytes):return {'__bytes__':base64.b64encode(value).decode()}
    raise TypeError('Unsupported archive data')

def decode(value):
    if set(value)=={'__bytes__'}:return base64.b64decode(value['__bytes__'])
    return value

TABLES=('document_bodies','originals','document_tags','document_aliases','document_summaries',
        'document_processing','chunks','document_files')

def archive(conn, doc_id):
    row=conn.execute('SELECT * FROM documents WHERE id=?',(doc_id,)).fetchone()
    if not row:raise ValueError('资料不存在')
    if row['status']=='processing':raise ValueError('该资料正在整理，请完成后再删除或替换')
    payload={'document':dict(row)}
    for table in TABLES:
        payload[table]=[dict(r) for r in conn.execute(f'SELECT * FROM {table} WHERE doc_id=?',(doc_id,))]
    conn.execute('INSERT INTO trash(doc_id,title,deleted_at,payload) VALUES(?,?,?,?)',
                 (doc_id,row['title'],time.time(),json.dumps(payload,default=encode,ensure_ascii=False)))
    manage.delete_document_full(conn,doc_id)

def restore(conn, trash_id):
    row=conn.execute('SELECT payload FROM trash WHERE id=?',(trash_id,)).fetchone()
    if not row:raise ValueError('回收记录不存在')
    payload=json.loads(row[0],object_hook=decode);doc=payload['document'];ident=doc['id']
    if conn.execute('SELECT 1 FROM documents WHERE id=?',(ident,)).fetchone():raise ValueError('资料编号已存在')
    if doc['category_id'] and not conn.execute('SELECT 1 FROM categories WHERE id=?',(doc['category_id'],)).fetchone():
        doc['category_id']=None;doc['category_path']='未分类'
    if doc['status'] in ('pending','processing'):doc['status']='failed';doc['error_message']='已恢复，可主动重新整理'
    def insert(table,item):
        keys=list(item);conn.execute(f'INSERT INTO {table} ({",".join(keys)}) VALUES ({",".join("?" for _ in keys)})',list(item.values()))
    insert('documents',doc)
    for table in TABLES:
        for item in payload.get(table,[]):insert(table,item)
    body=payload['document_bodies'][0]['clean_text']
    conn.execute('INSERT INTO fts_docs(rowid,title,body) VALUES(?,?,?)',(ident,db.seg(doc['title']),db.seg(body)))
    for item in payload.get('document_tags',[]):conn.execute('UPDATE tags SET doc_count=doc_count+1 WHERE id=?',(item['tag_id'],))
    if doc['category_id']:manage._enter_category(conn,ident,doc['category_id'],manage._model())
    conn.execute('DELETE FROM trash WHERE id=?',(trash_id,))
    return ident

def replace_confirmed(conn,text,new_id,old_id,expected_hash):
    from .dedup import loose_text
    old=conn.execute('SELECT d.content_hash,b.clean_text FROM documents d JOIN document_bodies b ON b.doc_id=d.id WHERE d.id=?',(old_id,)).fetchone()
    if not old or old['content_hash']!=expected_hash:raise ValueError('原资料已变化，请重新提交并确认')
    if old_id==new_id or loose_text(old['clean_text']) not in loose_text(text):raise ValueError('替换内容必须完整包含所选旧资料')
    archive(conn,old_id)


def file_type_expression(ident='d.id'):
    # Read existing original metadata, never rewrite historical documents.
    clauses=' '.join("WHEN lower(o.filename) LIKE '%."+ext+"' THEN '"+kind+"'" for ext,kind in FORMATS.items())
    return f"COALESCE((SELECT file_type FROM document_files WHERE doc_id={ident}), (SELECT CASE {clauses} ELSE 'OTHER' END FROM originals o WHERE o.doc_id={ident}), CASE WHEN (SELECT source_type FROM documents WHERE id={ident}) IN ('paste','float_window') THEN 'TXT' ELSE 'OTHER' END)"


def format_intent(query):
    """Conservative metadata intent; PDF parsing/conversion remains a content query."""
    q=query.strip()
    names=r'(pdf|word|docx|excel|xlsx|txt|markdown|md)'
    pure=re.fullmatch(r'(?:请)?(?:帮我|给我)?(?:查找|搜索|找出|列出|查看|所有|全部)*\s*(?:格式(?:为|是)|类型(?:为|是))?\s*'+names+r'\s*(?:格式)?(?:的)?(?:文件|文档|资料)?',q,re.I)
    english=re.fullmatch(r'(?:find|show|list)?\s*(?:all|my|the)?\s*'+names+r'\s*(?:files?|documents?)?',q,re.I)
    match=pure or english
    if not match:return None
    return {'pdf':'PDF','word':'WORD','docx':'WORD','excel':'EXCEL','xlsx':'EXCEL','txt':'TXT','markdown':'MARKDOWN','md':'MARKDOWN'}[match.group(1).lower()]
