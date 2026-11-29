import re,csv
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
_os.chdir(UP.data('raw', 'traffic-p10'))  # paths below are relative to the dataset folder, as before
SRC='pdf/dpr_phase2_part1_line2A_2B_2024.txt'
pages=open(SRC,errors='ignore').read().split('\f')
def lines(pp):
    for p in pp:
        for ln in pages[p-1].splitlines(): yield p,ln
N=lambda s:int(s.replace(',',''))
names={}
# names for SL (T3-20) with wrapped names
def grabnames(pp,prefix):
    buf=[]
    for p,ln in lines(pp):
        m=re.match(r'^\s*\d+\s+(%s_\d+A?)\s*(.*?)\s{2,}([\d,]+)\s+'%prefix,ln)
        if m:
            nm=m.group(2).strip()
            if re.match(r'^[\d\s,]*$',nm): nm=''
            if not nm: nm=' '.join(buf)
            if m.group(1) not in names and nm: names[m.group(1)]=(nm,p)
            buf=[]
        else:
            s=ln.strip()
            if s and not re.search(r'Screen Line|Location|Count|Share|S\. N|Total|PROJECT|Characteristics|UMTC|^\d+$|^on ID',s,re.I) and len(s)<40: buf.append(s)
            elif not s: pass
grabnames([158,159],'SL'); grabnames([148,149],'OC'); grabnames([167],'MB'); grabnames([170,171],'TMC')
names={k:v for k,v in names.items()}
# trailing-name fix: name lines after id row (wrap below). Manual fixes from text:
fix={'SL_17':'Maha Rishi Shinde Bridge','SL_21':'Magarpatta River Bridge','SL_28':'Jai Ganesh Chowk_Spicer road','SL_29':'Aundh Ravet BRTS Road','SL_31':'Mahatma Jyotiba Phule Bridge',
'OC_02':'Sambhaji Chowk Alandi Road','OC_03':'Nagar Road Bakori Phata_Wagholi','OC_04':'Kawadipeth Toll Plaza Solapur Road','OC_09':'Near Bhugaon Mulshi Road','OC_11':'Dehu Road Toll Plaza Mumbai-Pune','OC_12':'Talwade Dehu Alandi Road','OC_15':'Nande-Balewadi Road (Mahalunge)','OC_16':'Manjari Village, Manjari Road','OC_19':'Maharashtra Cricket Association'}
for k,v in fix.items(): names[k]=(v,names.get(k,('',None))[1])
rows={}
def put(i,**kw): rows.setdefault(i,{'site_id':i}).update(kw)
# totals
for p,ln in lines([158,159,148,149,167,170,171]):
    m=re.match(r'^\s*\d+\s+((?:SL|OC|MB|TMC)_\d+A?)\b.*?\s([\d,]{4,})\s+(?:[\d.]+%\s+)?([\d,]{4,})(?:\s+[\d.]+%)?\s*$',ln)
    if m: put(m.group(1),total_vehicles_16or24h=N(m.group(2)),total_pcu=N(m.group(3)),total_pdf_page=p)
# class counts SL T3-21 (159,160), OC T3-12 (150)
for p,ln in lines([159,160]):
    m=re.match(r'^\s*\d+\s+(SL_\d+)\s+'+r'\s+'.join([r'(\d+)']*7)+r'\s*$',ln)
    if m: put(m.group(1),**dict(zip(['c_2W','c_4W','c_3W','c_Bus','c_Goods','c_NMT','c_Others'],map(int,m.groups()[1:]))),class_pdf_page=p)
for p,ln in lines([150]):
    m=re.match(r'^\s*(OC_\d+)\s+(\d+)\s+(\d+)\s+'+r'\s+'.join([r'(\d+)']*7)+r'\s*$',ln)
    if m: put(m.group(1),**dict(zip(['c_2W','c_4W','c_3W','c_Bus','c_Goods','c_NMT','c_Others'],map(int,m.groups()[3:]))),class_pdf_page=p)
for p,ln in lines([169]):
    m=re.match(r'^\s*\d+\s+(MB_\d+A?)\s+'+r'\s+'.join([r'([\d,]+)']*12)+r'\s*$',ln)
    if m:
        g=[N(x) for x in m.groups()[1:]]
        put(m.group(1),**dict(zip(['c_2W','c_4W','c_3W','c_Bus','c_NMT'],g[:5])),class_pdf_page=p,class_note='T3-29 passenger vehicles only (goods/others excluded)')
for p,ln in lines([171,172]):
    m=re.match(r'^\s*\d+\s+(TMC_\d+)\s+'+r'\s+'.join([r'(\d+)']*6)+r'\s*$',ln)
    if m: put(m.group(1),**dict(zip(['c_2W','c_4W','c_3W','c_Bus','c_Goods','c_NMT'],map(int,m.groups()[1:]))),class_pdf_page=p)
# peak hour
for p,ln in lines([152]):
    m=re.match(r'^\s*(\d+)\s+(.+?)\s{2,}(\d{4}-\d{4})\s+(\d+)\s+(\d+)\s+([\d.]+)%',ln)
    if m: put('OC_%02d'%int(m.group(1)),peak_hour=m.group(3),peak_vehicles=int(m.group(4)),peak_pcu=int(m.group(5)),peak_share_pct=float(m.group(6)),peak_pdf_page=p)
for p,ln in lines([162,163]):
    m=re.match(r'^\s*\d+\s+(SL_\d+)\s+\d+\s+\d+\s+(\d{4}-\d{4})\s+(\d+)\s+(\d+)\s+(\d+)%',ln)
    if m: put(m.group(1),peak_hour=m.group(2),peak_vehicles=int(m.group(3)),peak_pcu=int(m.group(4)),peak_share_pct=float(m.group(5)),peak_pdf_page=p)
for p,ln in lines([174,175]):
    m=re.match(r'^\s*\d+\s+(TMC_\d+)\s+(\d{1,2}:\d{2}-\d{1,2}:\d{2})\s+(\d+)\s+(\d+)\s+([\d.]+)%',ln)
    if m: put(m.group(1),peak_hour=m.group(2),peak_vehicles=int(m.group(3)),peak_pcu=int(m.group(4)),peak_share_pct=float(m.group(5)),peak_pdf_page=p)
for p,ln in lines([168]):
    m=re.match(r'^\s*\d+\s+(MB_?\d+A?)\s+(\d{4}-\d{4})\s+(\d+)\s+(\d+)\s+(\d+)%',ln)
    if m:
        i='MB_09' if m.group(1)=='MB_9' else m.group(1)
        put(i,peak_hour=m.group(2),peak_vehicles=int(m.group(3)),peak_pcu=int(m.group(4)),peak_share_pct=float(m.group(5)),peak_pdf_page=p)
# CMP2018 comparison T3-54/55
for p,ln in lines([200,201]):
    m=re.match(r'^\s*\d+\s+((?:SL|OC)_\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s',ln)
    if m: put(m.group(1),cmp2018_vehicles=int(m.group(3)),cmp2018_grown_to_2021=int(m.group(4)),cmp_compare_pdf_page=p)
cols=['site_id','site_name','type','screenline','survey','survey_hours','total_vehicles_16or24h','total_pcu','c_2W','c_4W','c_3W','c_Bus','c_Goods','c_NMT','c_Others','peak_hour','peak_vehicles','peak_pcu','peak_share_pct','cmp2018_vehicles','cmp2018_grown_to_2021','total_pdf_page','class_pdf_page','peak_pdf_page','cmp_compare_pdf_page','class_note']
out=[]
for i,r in rows.items():
    pre=i.split('_')[0]
    r['site_name']=names.get(i,('',''))[0]
    r['type']={'SL':'screen line','OC':'outer cordon','MB':'mid-block','TMC':'intersection (total entering, all arms)'}[pre]
    r['survey_hours']={'SL':16,'OC':24,'MB':16,'TMC':16}[pre]
    r['survey']='DPR Pune Metro Phase-2 (UMTC primary surveys, videographic, typical working day, Nov-Dec 2021)'
    if pre=='SL':
        n=int(i.split('_')[1]); r['screenline']='North-South (rail line + Mutha river)' if n<=20 else 'East-West (Mula & Mula-Mutha rivers)'
    out.append(r)
key=lambda r:(['SL','OC','MB','TMC'].index(r['site_id'].split('_')[0]),r['site_id'])
out.sort(key=key)
with open('csv/dpr2021_counts_screenline_cordon_midblock_tmc.csv','w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=cols,extrasaction='ignore'); w.writeheader(); w.writerows(out)
import collections
c=collections.Counter(r['site_id'].split('_')[0] for r in out); print(c)
for r in out:
    miss=[k for k in ['site_name','total_vehicles_16or24h','c_2W','peak_hour'] if r.get(k) in (None,'')]
    if miss: print(r['site_id'],miss)
# checks
sl=[r for r in out if r['site_id'].startswith('SL')]
print('SL total',sum(r['total_vehicles_16or24h'] for r in sl),'expected 2322333')
for r in out:
    if 'c_Goods' in r and r['site_id'][:2] in('SL','OC'):
        s=sum(r.get(k,0) for k in ['c_2W','c_4W','c_3W','c_Bus','c_Goods','c_NMT','c_Others'])
        if s!=r['total_vehicles_16or24h']: print('class sum mismatch',r['site_id'],s,r['total_vehicles_16or24h'])
