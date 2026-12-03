from pathlib import Path
import json, sys, math, time
from PIL import Image, ImageDraw

def render(manifest, output):
 for label,az,el in [('iso',0.71,0.55),('side',0.0,0.0)]:
  then=time.perf_counter();triangles=[]
  for part in manifest['parts']:
   pos=part['position'];indices=part['index'];color=part['color'].lstrip('#');rgb=[int(color[i:i+2],16) for i in (0,2,4)]
   points=[]
   for x,y,z in zip(pos[::3],pos[1::3],pos[2::3]):
    u=x*math.cos(az)-y*math.sin(az);v=x*math.sin(az)+y*math.cos(az)
    points.append((u,v*math.sin(el)-z*math.cos(el),v*math.cos(el)+z*math.sin(el)))
   for ia,ib,ic in zip(indices[::3],indices[1::3],indices[2::3]):
    a,b,c=points[ia],points[ib],points[ic]
    edge1=[b[k]-a[k] for k in range(3)];edge2=[c[k]-a[k] for k in range(3)]
    normal=[edge1[(k+1)%3]*edge2[(k+2)%3]-edge1[(k+2)%3]*edge2[(k+1)%3] for k in range(3)]
    norm=math.sqrt(sum(e*e for e in normal))
    if norm<1e-12 or abs(normal[2])/norm<1e-8:continue
    light=.52+.4*abs((normal[0]*.3-normal[1]*.45+normal[2]*.84)/norm)
    triangles.append((sum(e[2] for e in (a,b,c))/3,(a,b,c),tuple(min(255,int(20+k*light)) for k in rgb)))
  assert triangles
  xs=[p[0] for _,tri,_ in triangles for p in tri];ys=[p[1] for _,tri,_ in triangles for p in tri]
  cx=(min(xs)+max(xs))/2;cy=(min(ys)+max(ys))/2;scale=min(1400/max(1e-9,max(xs)-min(xs)),810/max(1e-9,max(ys)-min(ys)))
  im=Image.new('RGB',(1536,960),'#f6f7f4');d=ImageDraw.Draw(im)
  for dep,tri,color in sorted(triangles,key=lambda t:t[0]):
   d.polygon([(768+(p[0]-cx)*scale,480+(p[1]-cy)*scale) for p in tri],fill=color)
  dest=output/f'{label}.webp'
  im.resize((768,480),Image.Resampling.LANCZOS).save(dest,quality=85)

render(json.loads(Path(sys.argv[1]).read_text(encoding="utf8")), Path(sys.argv[2]))
