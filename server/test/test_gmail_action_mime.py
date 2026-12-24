import base64, importlib.util, unittest
from email.message import EmailMessage
from email import policy
from email.parser import BytesParser
from pathlib import Path
spec=importlib.util.spec_from_file_location('gmail_mime',Path(__file__).parents[1]/'scripts/gmail_action_mime.py')
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def raw(msg): return base64.urlsafe_b64encode(msg.as_bytes(policy=policy.SMTP)).decode().rstrip('=')
def fixture():
    msg=EmailMessage();msg['From']='Owner <owner@example.com>';msg['To']='Recipient <a@example.com>';msg['Cc']='c@example.com';msg['Bcc']='b@example.com';msg['Subject']='Re: Пример';msg['In-Reply-To']='<source@example.com>';msg['References']='<root@example.com> <source@example.com>';msg['Date']='Mon, 1 Dec 2025 10:00:00 +0000';msg['Message-ID']='<draft@example.com>'
    msg.set_content('Текст\n');msg.add_alternative('<p>Текст</p>\n',subtype='html');msg.add_attachment(b'\x00\x01binary\xff',maintype='application',subtype='octet-stream',filename='file.bin');return msg
class MimeTests(unittest.TestCase):
    def test_roundtrip_fields_and_attachments_reply_headers(self):
        before=fixture();v=m.inspect(raw(before));fields={**v['fields'],'subject':'Re: Изменено','body':'Новый текст','html':'<b>Новый текст</b>'};out=m.rewrite(raw(before),fields);after=BytesParser(policy=policy.default).parsebytes(base64.urlsafe_b64decode(out+'='*(-len(out)%4)))
        for h in ['In-Reply-To','References','Cc','Bcc','From']:self.assertEqual(str(before[h]),str(after[h]))
        self.assertEqual(list(after.iter_attachments())[0].get_payload(decode=True),b'\x00\x01binary\xff');self.assertIn('Новый текст',after.get_body(('plain',)).get_content());self.assertEqual(str(after['Subject']),'Re: Изменено')
    def test_same_semantics_ignores_server_messageid_date_received(self):
        msg=fixture();a=m.inspect(raw(msg));msg.replace_header('Date','Tue, 2 Dec 2025 11:00:00 +0000');msg.replace_header('Message-ID','<new@example.com>');msg['Received']='from gmail';self.assertEqual(a['fingerprint'],m.inspect(raw(msg))['fingerprint'])
    def test_noop_rewrite_keeps_semantic_fingerprint(self):
        source=raw(fixture());self.assertEqual(m.inspect(source)["fingerprint"],m.inspect(m.rewrite(source,m.inspect(source)["fields"]))["fingerprint"])
    def test_external_change_detected(self):
        msg=fixture();a=m.inspect(raw(msg));msg.replace_header('Cc','changed@example.com');self.assertNotEqual(a['fingerprint'],m.inspect(raw(msg))['fingerprint'])
    def test_signed_readonly(self):
        msg=fixture();msg.set_type('multipart/signed');v=m.inspect(raw(msg));self.assertTrue(v['readonly']);self.assertRaises(ValueError,m.rewrite,raw(msg),v['fields'])
    def test_rejects_identity_and_header_injection(self):
        msg=fixture();v=m.inspect(raw(msg));self.assertRaises(ValueError,m.rewrite,raw(msg),{**v['fields'],'draft_id':'other'});self.assertRaises(ValueError,m.rewrite,raw(msg),{**v['fields'],'subject':'Hi\r\nBcc: other@example.com'})
    def test_empty_recipient_and_html_stay_explicit(self):
        msg=EmailMessage();msg['Subject']='';msg.set_content('');msg.add_alternative('<p></p>',subtype='html');v=m.inspect(raw(msg));self.assertIn('html',v['fields']);self.assertEqual(v['fields']['to'],'');self.assertFalse(v['readonly']);self.assertTrue(m.rewrite(raw(msg),v['fields']));self.assertEqual(v['fingerprint'],m.inspect(m.rewrite(raw(msg),v['fields']))['fingerprint'])
if __name__=='__main__':unittest.main()
