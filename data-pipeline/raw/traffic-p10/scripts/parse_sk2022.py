import re,csv
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
_os.chdir(UP.data('raw', 'traffic-p10'))  # paths below are relative to the dataset folder, as before
pages=open('pdf/dpr_swargate_katraj_2022.txt',errors='ignore').read().split('\f')
N=lambda s:int(s.replace(',',''))
out=[]
sec=None
for p in [99,100,101,102]:
    for ln in pages[p-1].splitlines():
        if 'Table 30' in ln: sec='cordon'
        if 'Table 31' in ln: sec='screen'
        if 'Table 32' in ln: sec='midblock'
        if re.search(r'^\s*North-South\s*$',ln): sl='North-South'
        if re.search(r'^\s*East-West\s*$',ln): sl='East-West'
        m=re.match(r'^\s*(\d{1,2})\s+(.+?)\s{2,}([\d,]{3,})\s+([\d,]{3,})(?:\s+([\d.]+)%)?\s*$',ln)
        if m and sec:
            out.append(dict(table={'cordon':'Table 30 (24h cordon)','screen':'Table 31 (16h screen line, 06:00-22:00)','midblock':'Table 32 (16h mid-block)'}[sec],
              no=int(m.group(1)),site=m.group(2).strip(),screenline=(sl if sec=='screen' else ''),vehicles=N(m.group(3)),pcu=N(m.group(4)),pdf_page=p,
              survey='CMP for PMC and PCMC 2018 (observed; as reproduced in Maha-Metro Swargate-Katraj revised DPR 21.12.2022)'))
with open('csv/cmp2018_observed_counts_via_swargate_katraj_dpr.csv','w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=list(out[0].keys())); w.writeheader(); w.writerows(out)
import collections; print(collections.Counter(r['table'] for r in out))
sc=[r for r in out if r['table'].startswith('Table 31')]
print('NS',sum(r['vehicles'] for r in sc if r['screenline']=='North-South'),'exp 2648020','EW',sum(r['vehicles'] for r in sc if r['screenline']=='East-West'),'exp 1436241')
print('cordon',sum(r['vehicles'] for r in out if r['table'].startswith('Table 30')),'exp 1055715','mb',sum(r['vehicles'] for r in out if r['table'].startswith('Table 32')),'exp 712648')
# Table 28 corridor peaks
rows=[];cur=None
for p in [93,94,95]:
    for ln in pages[p-1].splitlines():
        m=re.match(r'^\s*(MB \d+)\s*\((.+?)\)\s+Time',ln)
        if m: cur=(m.group(1),m.group(2))
        m=re.match(r'^\s*(Morning|Evening) Peak \((Vehicles|PCUs)\)\s+(.+?)\s{2,}(\d+)\s*$',ln)
        if m and cur: rows.append(dict(site_id=cur[0],road=cur[1],period=m.group(1),unit=m.group(2),hour=m.group(3).strip(),count=int(m.group(4)),pdf_page=p,survey='Maha-Metro Swargate-Katraj DPR 2022 videographic TVC (survey date not stated in report; model base 2017)'))
with open('csv/swargate_katraj_dpr2022_corridor_peak_hour_counts.csv','w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=list(rows[0].keys())); w.writeheader(); w.writerows(rows)
print(len(rows), sorted({r['site_id'] for r in rows},key=lambda s:int(s.split()[1])))
