import re,csv
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
_os.chdir(UP.data('raw', 'traffic-p10'))  # paths below are relative to the dataset folder, as before
SRC='pdf/cmp_pmr_update_2024_final.txt'
URL='https://www.punemetrorail.org/download/Updation%20of%20CMP%20for%20PMR.pdf'
pages=open(SRC,errors='ignore').read().split('\f')
num=lambda s:int(s.replace(',',''))
# --- traffic intensity tables
row=re.compile(r'^\s*(\d{1,2})\s+(.+?)\s{2,}([\d,]+)\s+([\d,]+)\s+(\d{1,2}[.:]\d{2}\s*-\s*\d{1,2}[.:]\d{2}|\d{1,2}[.:]\d{2}[.:]\d{2}[.:]\d{2})\s+([\d,]+)\s+([\d.]+)\s*$')
def grab(pgs,table):
    out=[]
    for p in pgs:
        prev=''
        for ln in pages[p-1].splitlines():
            m=row.match(ln)
            if m:
                name=m.group(2).strip()
                out.append(dict(table=table,site_no=int(m.group(1)),site=name,total_vehicles=num(m.group(3)),total_pcu=num(m.group(4)),
                  peak_hour=m.group(5).replace(':','.').replace(' ',''),peak_hour_pcu=num(m.group(6)),peak_hour_share_pct=float(m.group(7)),pdf_page=p))
            prev=ln
    return out
# site names split across lines: fix by annexure lists later
ann={}
for p in range(398,412):
    for ln in pages[p-1].splitlines():
        m=re.match(r'^\s*(\d{1,2})\s+(NS|EW)\s+(.+?)\s{2,}(River Bridge|Road Over Bridge|Road Under Bridge|Level Crossing|Hinjawadi River Bridge)\s+(\d+)\s*hours',ln)
        if m: ann[int(m.group(1))]=(m.group(2),m.group(3).strip(),m.group(4),int(m.group(5)))
sl=grab([132,133,134],'CMP2024 Table 2-45 screen line')
for r in sl:
    a=ann.get(r['site_no'])
    r['screenline']=a[0] if a else ''; r['location_type']=a[2] if a else ''; r['survey_duration_h']=a[3] if a else ''
    r['region']='PMRDA' if r['site_no']<=12 else ('PMC' if r['site_no']<=51 else 'PCMC')
ic=grab([130],'CMP2024 Table 2-43 inner cordon')
mb=grab([135],'CMP2024 Table 2-46 mid-block')
print(len(sl),len(ann),len(ic),len(mb))
miss=set(range(1,64))-{r['site_no'] for r in sl}; print('screen missing',miss)
print('ic missing',set(range(1,19))-{r['site_no'] for r in ic},'mb missing',set(range(1,19))-{r['site_no'] for r in mb})
cols=['table','site_no','site','region','screenline','location_type','survey_duration_h','total_vehicles','total_pcu','peak_hour','peak_hour_pcu','peak_hour_share_pct','pdf_page']
for name,rows in [('cmp2024_screenline_63_sites.csv',sl),('cmp2024_inner_cordon_18_sites.csv',ic),('cmp2024_midblock_18_sites.csv',mb)]:
    with open('csv/'+name,'w',newline='') as f:
        w=csv.DictWriter(f,fieldnames=cols,extrasaction='ignore'); w.writeheader(); [w.writerow(r) for r in rows]
# --- zone pop/emp
def zones(prange,label):
    d={}
    for p in prange:
        for ln in pages[p-1].splitlines():
            for m in re.finditer(r'(?:^|\s{2,})(\d{1,3})\s+([A-Za-z][^\d]*?[A-Za-z\)\.]),?\s{2,}([\d,]+)(?=\s|$)',ln):
                z=int(m.group(1));
                if z not in d: d[z]=(m.group(2).strip(),num(m.group(3)),p)
    return d
pop=zones(range(380,387),'pop'); emp=zones(range(388,396),'emp')
pop.setdefault(326,('CME',None,385));pop.setdefault(327,('Rakshak Society, Bharat Electronics Colony, Shastri Nagar',None,385));emp.setdefault(326,('CME',None,393));emp.setdefault(327,('Rakshak Society, Bharat Electronics Colony, Shastri Nagar',None,393))
print('zones pop',len(pop),max(pop),'emp',len(emp),max(emp))
print('pop missing',sorted(set(range(1,max(pop)+1))-set(pop))[:40]); print('emp missing',sorted(set(range(1,max(emp)+1))-set(emp))[:40])
with open('csv/cmp2024_zone_population_employment_2024.csv','w',newline='') as f:
    w=csv.writer(f); w.writerow(['zone_no','zone_name','population_2024','employment_2024','pop_pdf_page','emp_pdf_page','source'])
    for z in sorted(set(pop)|set(emp)):
        w.writerow([z,(pop.get(z) or emp.get(z))[0],pop.get(z,('',None,''))[1],emp.get(z,('',None,''))[1],pop.get(z,('','',''))[2],emp.get(z,('','',''))[2],'CMP PMR update Oct 2024, Annexure 2.1/2.2'])
print(sum(v[1] or 0 for v in pop.values()), sum(v[1] or 0 for v in emp.values()), 'expected 10378004 4568932')
