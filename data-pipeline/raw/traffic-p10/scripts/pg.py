import sys,re
f,pat=sys.argv[1],sys.argv[2]
t=open(f,errors='ignore').read().split('\f')
for i,p in enumerate(t,1):
    for ln in p.splitlines():
        if re.search(pat,ln,re.I): print(i,'|',ln.strip()[:150])
