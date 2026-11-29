"""Compile Google Maps typical journey times (read 2026-11-25 IST by browser, Depart at Tue 2026-12-01, origin local time)
into journey_times.csv. Values copied verbatim by the browser sessions (notes in raw/). Point estimate = midpoint of the
'typically low-high' range (Google shows a range, not a single figure); single values used as-is."""
import json, csv
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
_os.chdir(UP.data('estimated', 'validation-v1'))  # paths below are relative to the dataset folder, as before
C={c['id']:c for c in json.load(open('scripts/corridors_snapped.json'))}
# id: (am_low, am_high, am_km, am_via, night_low, night_high, night_km, night_via, session)
R={
'jt01_satara_katraj_swargate':(10,22,4.8,'NH60',9,16,4.8,'NH60','gmaps-jt-b1'),
'jt02_sinhagad_vadgaon_rajaram':(5,8,2.9,'Sinhgad Rd Flyover',4,6,2.9,'Sinhgad Rd Flyover','gmaps-jt-b1'),
'jt03_karve_karishma_deccan':(8,18,3.1,'Karve Rd and NH 753F',6,12,3.1,'Karve Rd and NH 753F','gmaps-jt-b1'),
'jt04_fc_deccan_shivajinagar':(3,7,1.5,'NH 753F',4,8,1.5,'NH 753F','gmaps-jt-b1'),
'jt05_jm_deccan_balgandharva':(7,14,2.8,'Chandrashekhar Agashe Path',7,12,2.8,'Chandrashekhar Agashe Path','gmaps-jt-b1'),
'jt06_nagar_yerwada_vimannagar':(8,16,3.4,'NH 753F/NH 965',6,10,3.4,'NH 753F/NH 965','gmaps-jt-b1'),
'jt07_solapur_pulgate_hadapsar':(14,26,5.9,'NH 65',12,20,5.9,'NH 65','gmaps-jt-b2'),
'jt08_paud_kothruddepot_paudphata':(7,14,2.9,'NH 753F',5,10,2.9,'NH 753F','gmaps-jt-b2'),
'jt09_baner_baner_university':(14,28,5.5,'Baner Rd',10,18,5.5,'Baner Rd','gmaps-jt-b2'),
'jt10_ganeshkhind_university_shivajinagar':(8,16,4.0,'Ganeshkhind Rd',6,12,4.0,'Ganeshkhind Rd','gmaps-jt-b2'),
'jt11_oldmumbai_bopodi_shivajinagar':(10,20,6.1,'Solapur - Mumbai Hwy',10,20,6.1,'Solapur - Mumbai Hwy','gmaps-jt-b2'),
'jt12_shivajird_swargate_shivajinagar':(12,24,4.8,'NH60',10,18,4.8,'NH60','gmaps-jt-b2'),
'jt13_tilak_swargate_alkachowk':(6,14,2.4,'Tilak Rd',5,12,2.4,'Tilak Rd','gmaps-jt-b3'),
'jt14_bajirao_shaniwarwada_swargate':(8,14,2.7,'NH60/NH 65',9,16,2.7,'NH60/NH 65','gmaps-jt-b3 + gmaps-jt-fix (same values)'),
'jt15_airport_shastrinagar_airport':(3,6,1.5,'New Airport Rd/Symbiosis Rd',4,4,1.5,'New Airport Rd/Symbiosis Rd (single value)','gmaps-jt-b3'),
'jt16_bundgarden_station_bundgarden':(3,7,1.3,'NH 753F',4,4,1.3,'NH 753F (single value)','gmaps-jt-b3'),
'jt17_ghole_sb_senapatibapat':(4,8,1.6,'Senapati Bapat Rd',3,7,1.6,'Senapati Bapat Rd','gmaps-jt-b3'),
'jt18_universityrd_aundh_university':(6,12,2.9,'Ganeshkhind Rd/Vidyapeeth Rd',5,8,2.9,'Ganeshkhind Rd/Vidyapeeth Rd','gmaps-jt-b3'),
'jt19_bypass_chandani_warje':(5,7,4.6,'NH 48',5,8,4.6,'NH 48','gmaps-jt-fix'),
'jt20_kondhwa_lullanagar_kondhwa':(5,9,2.1,'Kondhwa Main Rd',5,8,2.1,'Kondhwa Main Rd','gmaps-jt-fix'),
'jt21_nibm_kondhwa_nibm':(4,8,1.9,'NIBM Post Office Rd',5,8,1.9,'NIBM Post Office Rd','gmaps-jt-fix'),
'jt22_kharadi_bypass_magarpatta':(9,20,3.6,'NH 965 and Hadapsar Rd',8,16,3.6,'NH 965 and Hadapsar Rd','gmaps-jt-fix'),
'jt23_pashan_pashan_university':(6,12,3.2,'Dr Homi Bhabha Rd/NDA Pashan Rd',5,8,3.2,'Dr Homi Bhabha Rd/NDA Pashan Rd','gmaps-jt-fix'),
'jt24_alandi_vishrantwadi_rto':(6,12,3.0,'NH 965',5,9,3.0,'NH 965','gmaps-jt-fix'),
'jt25_hinjewadi_wakad_phase1':(6,12,2.2,'Hinjawadi Rd / New Wakad-Hinjawadi Link Rd',4,7,2.2,'Hinjawadi Rd / New Wakad-Hinjawadi Link Rd','gmaps-jt-b5'),
'jt26_laxmi_bt_kawade_mg':(10,18,4.0,'Ganesh Rd',9,14,2.9,'RB Kumthekar Rd and Mirza Galib Rd (different route from AM)','gmaps-jt-b5'),
'jt27_sangamwadi_rto_yerwada':(10,22,4.1,'NH 753F',8,16,4.1,'NH 753F','gmaps-jt-b5'),
'jt28_mgroad_camp':(8,14,3.4,'Wanawadi Rd',8,14,3.4,'Wanawadi Rd','gmaps-jt-b5'),
}
TS={'am':1796115600,'night':1796166000}
rows=[]
for i,(a1,a2,ak,av,n1,n2,nk,nv,sess) in R.items():
    c=C[i]
    for per,(lo,hi,km,via,ts,hr) in {'am':(a1,a2,ak,av,TS['am'],9),'night':(n1,n2,nk,nv,TS['night'],23)}.items():
        o,d=c['o_snap'],c['d_snap']
        rows.append(dict(record_id=f'{i}_{per}',corridor_id=i,road=c['road'],road_class_osm=c['cls'],area=c['area'],period=per,hour=hr,
          o_lat=o[0],o_lng=o[1],d_lat=d[0],d_lng=d[1],route_km_google=km,route_km_osm=round(c['route_m']/1000,2),via_google=via,
          typical_low_min=lo,typical_high_min=hi,point_min=(lo+hi)/2,point_basis='midpoint of Google typical range' if lo!=hi else 'single typical value',
          seed_way_ids=' '.join(map(str,c['way_ids'])),
          source='Google Maps directions, driving, Depart at Tue 2026-12-01 '+('09:00' if per=='am' else '23:00')+' IST (typical traffic)',
          url=f"https://www.google.com/maps/dir/'{o[0]:.6f},{o[1]:.6f}'/'{d[0]:.6f},{d[1]:.6f}'/data=!4m6!4m5!2m3!6e0!7e2!8j{ts}!3e0?hl=en",
          accessed='2026-11-25 IST',method='browser read of the first (recommended) route card; '+sess,label='estimated (third-party, Google Maps typical time; not a measurement, not official)'))
with open('journey_times.csv','w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=list(rows[0].keys())); w.writeheader(); w.writerows(rows)
print(len(rows),'rows')
for r in rows:
    if abs(r['route_km_google']-r['route_km_osm'])/r['route_km_google']>0.15: print('route length differs >15%:',r['record_id'],r['route_km_google'],r['route_km_osm'])
