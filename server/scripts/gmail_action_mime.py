"""Server-only MIME editor. No network, credentials or message execution."""
import base64, hashlib, json, sys
from email import policy
from email.parser import BytesParser
from email.headerregistry import Address
from email.utils import getaddresses

HEADER_FIELDS={'to':'To','cc':'Cc','bcc':'Bcc','subject':'Subject'}
def parse(raw):
    if not isinstance(raw,str) or len(raw)>8_000_000: raise ValueError('unsupported_size')
    return BytesParser(policy=policy.default).parsebytes(base64.urlsafe_b64decode(raw+'='*(-len(raw)%4)))
def body_parts(msg):
    found={};unsupported=False
    def visit(part):
        nonlocal unsupported
        if part.get_content_type() in ('multipart/signed','multipart/encrypted','application/pkcs7-mime'):unsupported=True
        if part.get_content_disposition()=='attachment' or part.get_filename() or part.get_content_maintype()=='message':return
        if part.is_multipart():
            for sub in part.iter_parts():visit(sub)
        elif part.get_content_type() in ('text/plain','text/html'):
            key='html' if part.get_content_type()=='text/html' else 'body'
            if key in found:unsupported=True
            found[key]=part
    visit(msg);return found,unsupported

def inspect(raw):
    msg=parse(raw);parts,unsupported=body_parts(msg)
    fields={key:str(msg.get(header,'')) for key,header in HEADER_FIELDS.items()}
    for key,part in parts.items():
        try:fields[key]=part.get_content()
        except (LookupError,UnicodeError):fields[key]='';unsupported=True
    attachments=[{'name':part.get_filename() or 'Вложение','bytes':len(part.get_payload(decode=True) or b'')} for part in msg.walk() if part.get_content_disposition()=='attachment' or part.get_filename()]
    volatile={'received','date','message-id','mime-version','content-type','content-transfer-encoding'}
    headers=[(key.lower(),str(value)) for key,value in msg.items() if key.lower() not in volatile and key.lower() not in HEADER_FIELDS]
    headers += [(key,fields[key]) for key in HEADER_FIELDS]
    content=[(part.get_content_type(),part.get_filename(),str(part.get('Content-ID','')),str(part.get('Content-Disposition','')),hashlib.sha256(part.get_payload(decode=True) or b'').hexdigest()) for part in msg.walk() if not part.is_multipart()]
    fingerprint=hashlib.sha256(json.dumps([sorted(headers),content],ensure_ascii=False,sort_keys=True).encode()).hexdigest()
    return {'fields':fields,'readonly':unsupported,'note':'Этот MIME нельзя безопасно редактировать здесь. Откройте черновик в Gmail.' if unsupported else None,'attachments':attachments,'fingerprint':fingerprint}

def rewrite(raw,fields):
    view=inspect(raw)
    if view['readonly'] or not isinstance(fields,dict) or set(fields)!=set(view['fields']):raise ValueError('unsupported_fields')
    for key,value in fields.items():
        if not isinstance(value,str) or len(value)>50_000 or '\x00' in value:raise ValueError('invalid_fields')
        if key in HEADER_FIELDS and ('\r' in value or '\n' in value or len(value)>2000):raise ValueError('invalid_header')
        if key in ('to','cc','bcc') and value.strip():
            addresses=getaddresses([value])
            if not addresses:raise ValueError('invalid_recipient')
            for _,address in addresses:
                checked=Address(addr_spec=address)
                if not checked.username or not checked.domain:raise ValueError('invalid_recipient')
    msg=parse(raw)
    for key,header in HEADER_FIELDS.items():
        if header in msg:del msg[header]
        if fields[key]:msg[header]=fields[key]
    parts,_=body_parts(msg)
    for key,part in parts.items():
        # Unchanged leaves keep original charset, encoding and bytes.
        if fields[key]==view['fields'][key]:continue
        protected=[(k,v) for k,v in part.raw_items() if k.lower() not in ('content-type','content-transfer-encoding','mime-version')]
        part.set_content(fields[key],subtype='html' if key=='html' else 'plain',charset='utf-8',cte='base64')
        for k,v in protected:
            if k not in part:part[k]=v
    return base64.urlsafe_b64encode(msg.as_bytes(policy=policy.SMTP)).decode().rstrip('=')

def main():
    data=json.load(sys.stdin);raw=data['raw']
    if 'fields' in data:raw=rewrite(raw,data['fields'])
    result=inspect(raw)
    if 'fields' in data:result['raw']=raw
    json.dump(result,sys.stdout,ensure_ascii=False)
if __name__=='__main__':
    try:main()
    except Exception:
        print(json.dumps({'error':'unsupported_or_invalid_mime'}));sys.exit(1)
