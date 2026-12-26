#!/usr/bin/python3 -I
"""Loopback stand-in for auth.openai.com + chatgpt.com, reached the way production reaches them: an HTTP CONNECT
proxy (HTTPS_PROXY). Every host name is answered here with a throw-away CA, so a test never leaves the machine.
What a token may do is written in the token: at-<flags>-<team>; the file <dir>/now-<team> replaces its flags later on, <dir>/down cuts the network. usage: mock_openai.py <dir> -> <dir>/port, <dir>/ca.pem, <dir>/log.jsonl
flags: ok | unknown | expired | revoked | localoff | noastra | empty | nofigures | slow"""
import base64, http.server, json, os, re, socket, ssl, subprocess, sys, threading, time, urllib.parse
def with_owner(pid=os.getppid()): # gone with the test, however it ends
    while os.getppid() == pid: time.sleep(1)
    os._exit(0)
threading.Thread(target=with_owner, daemon=True).start()
D = sys.argv[1];  LOG = open(D + '/log.jsonl', 'a', buffering=1); USED = set()
def sh(*a): subprocess.run(a, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, cwd=D)
sh('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=lab-ca', '-addext', 'basicConstraints=critical,CA:TRUE')
sh('openssl', 'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=lab')
open(D + '/ext', 'w').write('subjectAltName=DNS:auth.openai.com,DNS:chatgpt.com,DNS:*.chatgpt.com,DNS:api.openai.com,DNS:*.openai.com\n')
sh('openssl', 'x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '2', '-extfile', 'ext')
TLS = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); TLS.load_cert_chain(D + '/srv.pem', D + '/srv.key')
def jwt(team, ttl):
    b = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip('=')
    return '.'.join([b({'alg': 'RS256', 'typ': 'JWT'}), b({'exp': int(time.time()) + ttl, 'email': team + '@example.com', 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-' + team, 'chatgpt_user_id': 'user-1', 'chatgpt_plan_type': 'business'}}), 'c2ln'])
def sse(evs): return ''.join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in evs).encode()
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def out(self, code, body, ct='application/json'):
        b = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code); self.send_header('content-type', ct); self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def err(self, status, msg, **kw): self.out(status, {'error': {'message': msg, 'type': None, 'param': None, 'code': None, **kw}, 'status': status})
    def handle_any(self):
        raw = self.rfile.read(int(self.headers.get('content-length') or 0)); p = self.path.split('?')[0]
        if self.headers.get('content-encoding') == 'zstd': raw = subprocess.run(['zstd', '-dc'], input=raw, capture_output=True).stdout
        try: body = json.loads(raw)
        except ValueError: body = dict(urllib.parse.parse_qsl(raw.decode('latin-1'))) or None
        tok = (self.headers.get('authorization') or '')[7:]; parts = tok.split('-'); team = parts[-1] if tok else ''; flags = parts[1:-1]
        if os.path.exists(f'{D}/now-{team}'): flags = open(f'{D}/now-{team}').read().split('-') # things changed since the token was made
        LOG.write(json.dumps({'m': self.command, 'host': self.headers.get('host'), 'p': p, 'team': team, 'acct': self.headers.get('chatgpt-account-id'), 'up': self.headers.get('upgrade'), 'b': body if p != '/oauth/token' else None}) + '\n')
        if p.endswith('/user-auth-credential/whoami'):
            if 'slow' in flags: time.sleep(90)
            for f, m in (('unknown', 'Unknown personal access token.'), ('expired', 'Personal access token has expired.'), ('revoked', 'Personal access token has been revoked.'), ('localoff', 'Codex local access is disabled for this workspace.')):
                if f in flags: return self.err(403, m, code='biscuit_baker_service_auth_credential_error_status')
            if 'ok' not in flags and 'noastra' not in flags and 'empty' not in flags: return self.err(403, 'Unknown personal access token.')
            return self.out(200, {'email': f'{team}@example.com', 'chatgpt_user_id': 'user-1', 'chatgpt_account_id': 'acct-' + team, 'chatgpt_plan_type': 'business', 'chatgpt_account_is_fedramp': False})
        # Signing in: the code is ac_<flags>_<team>, good once. The mock's log keeps no code.
        if p == '/oauth/token' and body.get('grant_type') == 'authorization_code':
            code = body['code']; t = code.split('_')[-1]
            if code in USED or 'bad' in code: return self.err(400, 'Invalid request. Please try again later.')
            USED.add(code); return self.out(200, {k: jwt(t, 3600) for k in ('id_token', 'access_token')} | {'refresh_token': f'rt1.SIGNINSECRET.{t}'})
        if p == '/oauth/token' and 'refresh_token' not in body: return self.err(400, 'no API key for a workspace login')
        if p == '/oauth/token' and '.dead.' in body['refresh_token']: return self.err(401, 'Your refresh token has already been used to generate a new access token. Please try signing in again.', type='invalid_request_error', code='refresh_token_reused')
        if p == '/oauth/token': return self.out(200, {k: jwt(body['refresh_token'].split('.')[-1], 3600) for k in ('id_token', 'access_token')} | {'refresh_token': 'rt2.' + body['refresh_token'].split('.')[-1]})
        if tok.count('.') == 2:
            claims = json.loads(base64.urlsafe_b64decode(tok.split('.')[1] + '==')); team = claims['https://api.openai.com/auth']['chatgpt_account_id'][5:]; flags = open(f'{D}/now-{team}').read().split('-') if os.path.exists(f'{D}/now-{team}') else ['ok']
            if 'revoked' in flags: return self.err(401, 'Your authentication token has been invalidated. Please try signing in again.', code='token_invalidated')
            if claims['exp'] < time.time(): return self.err(401, 'Provided authentication token is expired. Please try signing in again.', code='token_expired')
        if p.endswith('/config/bundle'): return self.out(200, {})
        if p.endswith('/accounts/check'): return self.out(200, {'accounts': [{'id': 'acct-' + team, 'name': 'Acme-' + team, 'plan_type': 'business', 'workspace_backend_origin': 'https://chatgpt.com', 'account_routing_override': 'us', 'is_deactivated': False}], 'account_ordering': ['acct-' + team]})
        if p.endswith('/wham/usage'): return self.out(200, {'plan_type': 'business', 'rate_limit': None, 'credits': {'has_credits': not {'empty', 'nofigures'} & set(flags), 'unlimited': False, 'balance': None if 'nofigures' in flags else '0' if 'empty' in flags else '321.5'}})
        if p.endswith('/codex/models'): return self.out(200, {'models': []})
        if p.endswith('/responses'):
            if self.headers.get('upgrade'): return self.err(426, 'use https')
            if 'noastra' in flags and body['model'] == 'gpt-6.3-astra': return self.out(400, {'detail': "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."})
            if 'empty' in flags: return self.out(429, {'error': {'type': 'usage_limit_reached', 'message': 'The usage limit has been reached', 'plan_type': 'business'}})
            foreign = [i for i in body['input'] if i.get('encrypted_content') and i['encrypted_content'] != 'ENC-' + team]
            if foreign: return self.err(400, 'The encrypted content could not be verified. Reason: Encrypted content organization_id did not match the target organization.', type='invalid_request_error', code='invalid_encrypted_content')
            if any(i.get('type') == 'compaction_trigger' for i in body['input']):
                return self.out(200, sse([{'type': 'response.created', 'response': {'id': 'resp_c'}}, {'type': 'response.output_item.done', 'item': {'type': 'compaction', 'encrypted_content': 'ENC-' + team}},
                    {'type': 'response.completed', 'response': {'id': 'resp_c', 'usage': {'input_tokens': 10, 'input_tokens_details': None, 'output_tokens': 2, 'output_tokens_details': None, 'total_tokens': 12}}}]), 'text/event-stream')
            n = time.time_ns(); said = [c.get('text', '') for i in body['input'] if i.get('role') == 'user' for c in i['content'] if isinstance(c, dict)]
            # "run <cmd>": have codex run it before answering.
            if said and said[-1].startswith('run ') and body['input'][-1].get('role') == 'user':
                return self.out(200, sse([{'type': 'response.created', 'response': {'id': f'resp_{n}'}},
                    {'type': 'response.output_item.done', 'item': {'type': 'custom_tool_call', 'id': f'ct_{n}', 'call_id': f'call_{n}', 'name': 'exec', 'namespace': 'functions', 'input': 'text((await tools.exec_command({cmd: ' + json.dumps(said[-1][4:].strip()) + '})).output)'}},
                    {'type': 'response.completed', 'response': {'id': f'resp_{n}', 'usage': {'input_tokens': 10, 'input_tokens_details': None, 'output_tokens': 2, 'output_tokens_details': None, 'total_tokens': 12}}}]), 'text/event-stream')
            return self.out(200, sse([{'type': 'response.created', 'response': {'id': f'resp_{n}'}},
                {'type': 'response.output_item.done', 'item': {'type': 'reasoning', 'id': f'rs_{n}', 'summary': [], 'encrypted_content': 'ENC-' + team}},
                {'type': 'response.output_item.done', 'item': {'type': 'message', 'role': 'assistant', 'id': f'msg_{n}', 'content': [{'type': 'output_text', 'text': f"[{team}/{body['model']}] {' '.join(re.findall('[0-9]{4}', ' '.join(said))) if '是几' in said[-1] else said[-1].strip()[:80]}"}]}},
                {'type': 'response.completed', 'response': {'id': f'resp_{n}', 'usage': {'input_tokens': 10, 'input_tokens_details': None, 'output_tokens': 2, 'output_tokens_details': None, 'total_tokens': 12}}}]), 'text/event-stream')
        self.out(404, {})
    do_GET = do_POST = do_PUT = handle_any
class Proxy(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_CONNECT(self):
        if os.path.exists(D + '/down'): return self.send_error(502)
        self.send_response(200); self.end_headers(); self.wfile.flush()
        try: H(TLS.wrap_socket(self.connection, server_side=True), self.client_address, self.server)
        except (OSError, ValueError): pass
        self.close_connection = True
s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Proxy); s.daemon_threads = True
open(D + '/port.tmp', 'w').write(str(s.server_port)); os.rename(D + '/port.tmp', D + '/port'); s.serve_forever()
