"""Local model profiles with Windows-user-bound encrypted API keys."""
import base64
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import threading
import time
import uuid
from urllib.parse import urlsplit
from . import config

_lock=threading.RLock()
PATH=config.ROOT/'data/model_profiles.json'
PROMPTS=config.ROOT/'data/prompt_overrides.json'
NAMES=('organize','classify','organize_classify','search_plan','search_rank','summarize','tags')
EFFORTS=('fast','balanced','high','max')
MODEL_CHOICES=('deepseek-flash','deepseek-v4-pro')

def _crypt(data, decrypt=False):
    if os.name!='nt':raise ValueError('本版本的页面密钥存储仅支持 Windows；其他系统请使用环境配置')
    class Blob(ctypes.Structure):
        _fields_=[('cbData',wintypes.DWORD),('pbData',ctypes.POINTER(ctypes.c_ubyte))]
    buffer=(ctypes.c_ubyte*len(data)).from_buffer_copy(data)
    src=Blob(len(data),buffer);out=Blob()
    fn=ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
    fn.argtypes=[ctypes.POINTER(Blob),ctypes.c_void_p,ctypes.c_void_p,ctypes.c_void_p,ctypes.c_void_p,wintypes.DWORD,ctypes.POINTER(Blob)]
    fn.restype=wintypes.BOOL
    if not fn(ctypes.byref(src),None,None,None,None,1,ctypes.byref(out)):raise ValueError('密钥加密/解密失败，请重新填写')
    try:return ctypes.string_at(out.pbData,out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree.argtypes=[ctypes.c_void_p]
        ctypes.windll.kernel32.LocalFree(out.pbData)

def _read(path,default):
    return json.loads(path.read_text(encoding='utf-8')) if path.exists() else default

def _write(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path.with_suffix('.tmp')
    tmp.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8');os.replace(tmp,path)

def public():
    with _lock:
        data=_read(PATH,{'profiles':[],'active':{}})
        return {'profiles':[{k:v for k,v in p.items() if k!='secret'}|{'has_key':bool(p.get('secret'))} for p in data['profiles']],
                'active':{**data.get('active',{}),**efforts(data),**models(data)},'environment':environment_public()}

def save(body):
    with _lock:
        data=_read(PATH,{'profiles':[],'active':{}})
        ident=str(body.get('id') or uuid.uuid4().hex)
        old=next((p for p in data['profiles'] if p['id']==ident),{})
        p={k:str(body.get(k,'')).strip() for k in ('name','provider','base_url','model')}
        if not p['model']:raise ValueError('请选择模型，或填写服务商提供的 API 模型 ID')
        if not p['name']:p['name']=p['provider']+' / '+p['model']
        if p['provider'] not in ('deepseek','openai','ollama'):raise ValueError('请选择支持的接口协议')
        url=urlsplit(p['base_url'])
        if url.scheme not in ('http','https') or not url.hostname or url.username or url.password or url.query or url.fragment:raise ValueError('接口地址格式不正确')
        if url.scheme=='http' and url.hostname not in ('127.0.0.1','localhost','::1'):raise ValueError('远程模型接口请使用 HTTPS')
        secret=body.get('api_key','')
        if not isinstance(secret,str):raise ValueError('密钥格式不正确')
        secret=secret.strip()
        p['network_mode']=body.get('network_mode','auto')
        if p['network_mode'] not in ('auto','direct','system'):raise ValueError('未知连接方式')
        p['response_mode']=body.get('response_mode','balanced')
        if p['response_mode'] not in ('fast','balanced'):raise ValueError('未知响应方式')
        p.update(id=ident,secret=base64.b64encode(_crypt(secret.encode())).decode() if secret else old.get('secret',''))
        if not p['secret'] and p['provider']!='ollama':raise ValueError('请填写 API Key')
        data['profiles']=[x for x in data['profiles'] if x['id']!=ident]+[p]
        if len(data['profiles'])>30:raise ValueError('最多保存30套配置')
        _write(PATH,data)
        return public() | {'saved_id':ident}

def activate(body):
    with _lock:
        data=_read(PATH,{'profiles':[],'active':{}})
        for key,value in efforts({'active':body}).items():
            if body.get(key,value) not in EFFORTS:raise ValueError('未知思考强度')
            data.setdefault('active',{})[key]=body.get(key,data.get('active',{}).get(key,value))
        for key in ('organize_model','search_model'):
            chosen=str(body.get(key) or '')
            if chosen not in ('',)+MODEL_CHOICES:raise ValueError('未知模型，请选择跟随连接、Flash 或 Pro')
            data.setdefault('active',{})[key]=chosen
        for purpose in ('organize','search'):
            ident=body.get(purpose,'')
            if ident and not any(p['id']==ident for p in data['profiles']):raise ValueError('配置不存在')
            data.setdefault('active',{})[purpose]=ident
        _write(PATH,data);return public()

def delete(ident):
    with _lock:
        data=_read(PATH,{'profiles':[],'active':{}})
        data['profiles']=[p for p in data['profiles'] if p['id']!=ident]
        data['active']={k:('' if v==ident else v) for k,v in data.get('active',{}).items()}
        _write(PATH,data);return public()

def selected(purpose='organize',ident=None):
    with _lock:
        data=_read(PATH,{'profiles':[],'active':{}})
        ident=ident or data.get('active',{}).get(purpose)
        return next((dict(p) for p in data['profiles'] if p['id']==ident),None)

def build(purpose='organize',ident=None):
    """按用途（organize/search）组装模型：连接来自 profile，模型可被各自用途覆盖。
    同一个 API Key 可以调用该账户下的不同模型，因此检索与整理不必准备两把密钥。"""
    from .llm import OpenAICompatLLM,OllamaLLM,build_llm
    data=_read(PATH,{'profiles':[],'active':{}})
    p=selected(purpose,ident)
    override=models(data).get(purpose+'_model','')
    if not p:
        if ident:raise ValueError('配置不存在')
        name=os.environ.get('ONLINE_LLM_PROVIDER') or os.environ.get('LLM_PROVIDER','deepseek')
        model=build_llm('deepseek' if name=='mock' else name)
        model.network_mode=os.environ.get('LLM_NETWORK_MODE','auto')
        model.response_mode=efforts(data)[purpose+'_effort']
        if override and name in ('deepseek','mock'):model.model=override
        model.timeout=timeout_for(model.response_mode)
        return model
    key=_crypt(base64.b64decode(p['secret']),True).decode() if p.get('secret') else ''
    if p['provider']=='ollama' and not key:return OllamaLLM(p['model'],p['base_url'])
    if p['provider']=='ollama':
        model=OllamaLLM(p['model'],p['base_url']);model.api_key=key;return model
    model=OpenAICompatLLM(key,p['base_url'],(override or p['model']) if p['provider']=='deepseek' else p['model'])
    model.network_mode=p.get('network_mode','auto')
    model.response_mode=efforts(data)[purpose+'_effort']
    model.timeout=timeout_for(model.response_mode)
    return model

def prompt_state(name):
    if name not in NAMES:raise ValueError('未知提示词')
    default=(Path(__file__).parent/'prompts'/f'{name}.txt').read_text(encoding='utf-8')
    with _lock:
        entry=_read(PROMPTS,{}).get(name,{})
        return {'name':name,'text':entry.get('text',default),'default':default,'history':entry.get('history',[])}

def save_prompt(name,text,reset=False):
    state=prompt_state(name)
    if reset:text=state['default']
    if not isinstance(text,str) or not 20<=len(text)<=20000:raise ValueError('提示词长度应为20至20000字')
    required=set(re.findall(r'\{([a-z_]+)\}',state['default']))
    if any('{'+k+'}' not in text for k in required):raise ValueError('请保留变量：'+', '.join(sorted(required)))
    with _lock:
        data=_read(PROMPTS,{})
        history=state['history']+[{'at':time.time(),'text':state['text']}]
        data[name]={'text':text,'history':history[-10:]};_write(PROMPTS,data)
    return prompt_state(name)


def environment_public():
    provider=os.environ.get('ONLINE_LLM_PROVIDER') or os.environ.get('LLM_PROVIDER','mock')
    configured=bool(os.environ.get('LLM_API_KEY','').strip()) or provider=='ollama'
    return {'provider':provider,
            'configured':configured,
            'base_url':os.environ.get('LLM_BASE_URL') or 'https://api.deepseek.com',
            'model':os.environ.get('LLM_MODEL') or 'deepseek-flash',
            'has_key':bool(os.environ.get('LLM_API_KEY'))}


def efforts(data):
    active=data.get('active',{})
    return {key:active.get(key,default) for key,default in (('organize_effort','high'),('search_effort','fast'))}

def models(data):
    """各用途的模型覆盖；空串表示沿用连接自身保存的模型。"""
    active=data.get('active',{})
    return {key:active.get(key,'') for key in ('organize_model','search_model')}


def timeout_for(effort):
    return {'fast':30,'balanced':60,'high':180,'max':240}.get(effort,60)
