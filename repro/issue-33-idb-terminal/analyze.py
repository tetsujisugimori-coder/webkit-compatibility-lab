import hashlib,json,pathlib,sys
D=pathlib.Path(__file__).parent
for name in ['chromium','webkit','focused-webkit']:
 f=D/(name+'.jsonl')
 rows=[json.loads(x) for x in f.read_text().splitlines()]
 started={r['trial'] for r in rows if r['kind']=='trial-start'}
 tested=[r for r in rows if r['kind']=='trial-result']
 pending=[r for r in tested if r.get('error','').startswith('deadline:write:')]
 terminal=[r for r in tested if not r.get('pass') and r.get('result',{}).get('ui')=='ABORTED']
 retained=[r for r in rows if r['kind']=='restart-read']
 print(json.dumps(dict(run=name,sha256=hashlib.sha256(f.read_bytes()).hexdigest(),started=len(started),completed=len(tested),expected_pass=sum(r['pass'] for r in tested),write_deadline=[r['trial'] for r in pending],unexpected_terminal_abort=[r['trial'] for r in terminal],clean_read_deadline=[r['trial'] for r in rows if r.get('stage')=='clean-read-failure' and 'deadline' in r.get('detail','')],restart=[len(retained),sum(r['pass'] for r in retained)]),ensure_ascii=False))
