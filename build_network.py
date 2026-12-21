import os,json, math, collections, sys, os
import sys
# Aufruf: python3 build_network.py export.geojson areas/ort.json BREITE LÄNGE [Name] [--alle]
# --alle behält auch Strassenstücke, die nicht mit dem Hauptnetz verbunden sind (sinnvoll für echte Läufer)
# BREITE/LÄNGE = Ursprung (Ortsmitte), Name = Anzeigename des Gebiets
KEEP_ALL='--alle' in sys.argv
_args=[a for a in sys.argv[1:] if not a.startswith('--')]
SRC,OUT,LAT0,LON0=_args[0],_args[1],float(_args[2]),float(_args[3])
AREA_NAME=_args[4] if len(_args)>4 else os.path.splitext(os.path.basename(OUT))[0].capitalize()
d=json.load(open(SRC))
KX=111320*math.cos(math.radians(LAT0)); KY=110540
def prj(lon,lat): return ((lon-LON0)*KX,(lat-LAT0)*KY)

ways=[]; skipped=collections.Counter()
for f in d['features']:
    p=f['properties']
    if p.get('tunnel') in ('yes','building_passage','culvert'): skipped['tunnel']+=1; continue
    if p.get('access') in ('private','no') and p.get('highway')!='primary': skipped['access']+=1; continue
    if p.get('service') in ('driveway','parking_aisle','drive-through'): skipped['service']+=1; continue
    if not p.get('highway'): skipped['keine Strasse']+=1; continue
    if p.get('highway') in ('motorway','motorway_link','trunk','trunk_link','platform','construction','proposed','raceway') or p.get('foot')=='no': skipped['nicht begehbar']+=1; continue
    pts=[prj(x,y) for x,y in f['geometry']['coordinates']]
    keys=[(round(x,7),round(y,7)) for x,y in f['geometry']['coordinates']]
    ways.append((p,pts,keys))
print('ways',len(ways),'skipped',dict(skipped))

cnt=collections.Counter()
for p,pts,keys in ways:
    for i,k in enumerate(keys):
        cnt[k]+= 1
        if i in (0,len(keys)-1): cnt[k]+=1   # Endpunkte zählen doppelt -> immer Knoten
isnode=lambda k: cnt[k]>=2

nid={}; nodes=[]
def node(k,pt):
    if k not in nid: nid[k]=len(nodes); nodes.append(pt)
    return nid[k]

def dp(pts,tol):
    if len(pts)<3: return pts
    (x1,y1),(x2,y2)=pts[0],pts[-1]
    dx,dy=x2-x1,y2-y1; L=math.hypot(dx,dy)
    best,bi=-1,0
    for i in range(1,len(pts)-1):
        x,y=pts[i]
        dist=abs(dy*(x-x1)-dx*(y-y1))/L if L else math.hypot(x-x1,y-y1)
        if dist>best: best,bi=dist,i
    if best>tol: return dp(pts[:bi+1],tol)[:-1]+dp(pts[bi:],tol)
    return [pts[0],pts[-1]]

edges=[]; seen=set()
for p,pts,keys in ways:
    start=0
    for i in range(1,len(keys)):
        if isnode(keys[i]) or i==len(keys)-1:
            a=node(keys[start],pts[start]); b=node(keys[i],pts[i])
            seg=pts[start:i+1]
            if a!=b:
                sig=(min(a,b),max(a,b),round(sum(math.hypot(seg[j+1][0]-seg[j][0],seg[j+1][1]-seg[j][1]) for j in range(len(seg)-1))))
                if sig not in seen:
                    seen.add(sig)
                    seg=dp(seg,1.5)
                    edges.append({'a':a,'b':b,'pts':seg,'hw':p.get('highway'),'name':p.get('name'),'bridge':p.get('bridge') in ('yes','viaduct','movable')})
            start=i
print('nodes',len(nodes),'edges',len(edges))

# größte Komponente
par=list(range(len(nodes)))
def find(x):
    while par[x]!=x: par[x]=par[par[x]]; x=par[x]
    return x
for e in edges: par[find(e['a'])]=find(e['b'])
sz=collections.Counter(find(e['a']) for e in edges)
best=sz.most_common(1)[0][0]
print('components',len(sz),'largest edges',sz[best],'of',len(edges))
def _plen(pts): return sum(math.hypot(pts[j+1][0]-pts[j][0],pts[j+1][1]-pts[j][1]) for j in range(len(pts)-1))
_dropped=collections.defaultdict(float); _where={}
for e in edges:
    r=find(e['a'])
    if r!=best:
        _dropped[r]+=_plen(e['pts']); _where.setdefault(r,(round(e['pts'][0][0]),round(e['pts'][0][1]),e['name']))
print('abgetrennte Teile (m, Ort in Metern, Name):',sorted([(round(v),_where[k]) for k,v in _dropped.items()],reverse=True)[:6],'| zusammen km',round(sum(_dropped.values())/1000,1))
if not KEEP_ALL:
    edges=[e for e in edges if find(e['a'])==best]
# Optional: Sackgassen am Rand entfernen. PRUNE_RAND=datei.json mit {"poly": [[x,y],...], "rand": Meter}.
# Entfernt wiederholt Kanten, die in einem Endpunkt (Grad 1) enden, der näher als "rand" am Polygonrand liegt.
if os.environ.get('PRUNE_RAND'):
    cfg=json.load(open(os.environ['PRUNE_RAND'])); PP=cfg['poly']; RM=cfg['rand']
    def _dseg(px,py,x1,y1,x2,y2):
        dx,dy=x2-x1,y2-y1; L=dx*dx+dy*dy
        t=0 if L==0 else max(0,min(1,((px-x1)*dx+(py-y1)*dy)/L))
        return math.hypot(px-x1-t*dx,py-y1-t*dy)
    def _rand(p): return min(_dseg(p[0],p[1],*PP[i],*PP[(i+1)%len(PP)]) for i in range(len(PP)))
    _rm=0
    while True:
        deg=collections.Counter()
        for e in edges: deg[e['a']]+=1; deg[e['b']]+=1
        keep=[e for e in edges if not ((deg[e['a']]==1 and _rand(nodes[e['a']])<=RM) or (deg[e['b']]==1 and _rand(nodes[e['b']])<=RM))]
        if len(keep)==len(edges): break
        _rm+=len(edges)-len(keep); edges=keep
    print('Sackgassen am Rand entfernt (Kanten):',_rm)
used=sorted({e['a'] for e in edges}|{e['b'] for e in edges})
remap={n:i for i,n in enumerate(used)}
nodes2=[nodes[n] for n in used]
for e in edges: e['a']=remap[e['a']]; e['b']=remap[e['b']]

def plen(pts): return sum(math.hypot(pts[j+1][0]-pts[j][0],pts[j+1][1]-pts[j][1]) for j in range(len(pts)-1))
total=sum(plen(e['pts']) for e in edges)
print('total km',round(total/1000,1),'nodes',len(nodes2),'edges',len(edges),'vertices',sum(len(e['pts']) for e in edges))
bl=[(e['name'],round(plen(e['pts']))) for e in edges if e['bridge'] and e['name']]
print('named bridges',collections.Counter(n for n,_ in bl).most_common(15))
xs=[p[0] for p in nodes2]; ys=[p[1] for p in nodes2]
print('extent m',round(min(xs)),round(max(xs)),round(min(ys)),round(max(ys)))

r1=lambda v: round(v,1)
out={'origin':[LAT0,LON0],
 'nodes':[[r1(x),r1(y)] for x,y in nodes2],
 'edges':[[e['a'],e['b'],[r1(c) for p in e['pts'] for c in p],1 if e['bridge'] else 0, e['hw'][0:3]] for e in edges],
 'bridgeNames':{}}
# Brückennamen: längste benannte Brücke je Name
bn={}
for e in edges:
    if e['bridge'] and e['name']:
        L=plen(e['pts']); 
        if e['name'] not in bn or L>bn[e['name']][0]:
            mid=e['pts'][len(e['pts'])//2]; bn[e['name']]=(L,r1(mid[0]),r1(mid[1]))
out['bridgeNames']={k:[v[1],v[2],round(v[0])] for k,v in bn.items() if v[0]>=60}
# Beschriftungen: die längsten Strassennamen, Position = Kantenmitte nahe dem Schwerpunkt
byname=collections.defaultdict(list)
for e in edges:
    if e['name']:
        pts=e['pts']; L=plen(pts); mid=pts[len(pts)//2]
        byname[e['name']].append((L,mid))
labs=[]
for n,lst in byname.items():
    tot=sum(l for l,_ in lst)
    cx=sum(l*m[0] for l,m in lst)/tot; cy=sum(l*m[1] for l,m in lst)/tot
    L,m=min(lst,key=lambda t:(t[1][0]-cx)**2+(t[1][1]-cy)**2)
    labs.append([n,r1(m[0]),r1(m[1]),round(tot)])
labs.sort(key=lambda t:-t[3])
out['labels']=labs[:10]
# Alle benannten Kanten als Beschriftungsanker: [Name, x, y, Winkel in Grad (lesbar, -90..90), Länge m]
streets=[]
for e in edges:
    if not e['name']: continue
    pts=e['pts']; L=plen(pts)
    if L<20: continue
    # Mitte nach Bogenlänge, Richtung aus dem Teilstück um die Mitte
    half=L/2; acc=0; k=0
    for k in range(len(pts)-1):
        d=math.hypot(pts[k+1][0]-pts[k][0],pts[k+1][1]-pts[k][1])
        if acc+d>=half: break
        acc+=d
    p0,p1=pts[k],pts[k+1]; d=math.hypot(p1[0]-p0[0],p1[1]-p0[1]) or 1; t=(half-acc)/d
    mx,my=p0[0]+(p1[0]-p0[0])*t,p0[1]+(p1[1]-p0[1])*t
    ang=math.degrees(math.atan2(-(pts[-1][1]-pts[0][1]),pts[-1][0]-pts[0][0])) if L<60 else math.degrees(math.atan2(-(p1[1]-p0[1]),p1[0]-p0[0]))
    if ang>90: ang-=180
    elif ang<=-90: ang+=180
    streets.append([e['name'],r1(mx),r1(my),round(ang),round(L)])
out['streets']=streets
print('Beschriftungen',len(streets),'Strassennamen',len(set(x[0] for x in streets)))
out['name']=AREA_NAME
print('labels',[(l[0],l[3]) for l in labs[:10]])
json.dump(out,open(OUT,'w'),separators=(',',':'),ensure_ascii=False)
import os; print('network.json KB',os.path.getsize(OUT)//1024)
