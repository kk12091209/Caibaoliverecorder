"""Prepare a small, clothed, stylized figure from the CC0 MakeHuman hm08 mesh.
Usage: python3 src/mesh.py <folder containing base.obj and macrodetails targets>
Only the prepared, quantized mesh ships in the demo.
"""
from pathlib import Path
from hair import add_hair
import math, struct, sys
from math import sin, cos, pi
data = Path(sys.argv[1])
points, quads, joints = [], [], {}
group = None
for line in (data/'base.obj').open():
    if line.startswith('v '):
        points.append(list(map(float, line.split()[1:])))
    elif line.startswith('g '):
        group = line.split()[1]
    elif line.startswith('f '):
        indices = [int(w.split('/')[0])-1 for w in line.split()[1:]]
        if group == 'body':
            quads.append(indices)
        elif group.startswith('joint-'):
            joints.setdefault(group, set()).update(indices)
for name,w in [('african-male-young',1/3),('asian-male-young',1/3),('caucasian-male-young',1/3),
               ('universal-male-young-maxmuscle-averageweight',.47),
               ('universal-male-young-averagemuscle-minweight',.15)]:
    for line in (data/(name+'.target')).open():
        if not line.strip() or line.startswith('#'): continue
        idx,*delta = line.split()
        for k,d in enumerate(delta): points[int(idx)][k] += w*float(d)
def joint(name):
    ids = joints['joint-l-'+name]
    return [sum(points[i][k] for i in ids)/len(ids) for k in range(3)]
s,e=joint('shoulder'),joint('elbow')
def fade(a,b,x):
    w=min(1,max(0,(x-a)/(b-a)))
    return w*w*(3-2*w)
def pose(p):
    x,y,z=p
    sign=1 if x>=0 else -1
    x=abs(x)
    if y>.2 or x>2.8:
        # Undo some elbow flexion, then lower the arm from the source A pose.
        shoulder=fade(1.53,2.36,x)*fade(.1,1.05,y) if x<2.8 else 1
        if x>2.35:
            dx=x-e[0]; dy=y-e[1]; dz=z-e[2]
            theta=math.radians(36)*fade(-.62,.65,dx*.67-dy*.66+dz*.30)
            bx,by=.70,math.sqrt(.51)
            a,b=dx*by-dy*bx,dx*bx+dy*by
            a1=a*cos(theta)+dz*sin(theta)
            x,y,z=e[0]+a1*by+b*bx,e[1]-a1*bx+b*by,e[2]+dz*cos(theta)-a*sin(theta)
        dx=x-s[0];dy=y-s[1];t=math.radians(-26)*shoulder
        x=s[0]+dx*cos(t)-dy*sin(t)
        y=s[1]+dx*sin(t)+dy*cos(t)
        if x>2.7:
            # Relax wrists and angle the palms slightly towards the viewer.
            amount=fade(1.18,.03,y)
            theta=.125*amount
            dx,dz=x-3.45,z-.62
            x=3.45+dx*cos(theta)-dz*sin(theta) - .22*fade(-.22,-1.1,y)
            z=.62+dx*sin(theta)+dz*cos(theta) - .19*fade(-.22,-1.1,y)
            y+=.23*fade(.97,-1.25,y)
    # Shape the torso and narrow the stance below the hip.
    width=.885+.065*fade(5.85,6.8,y) if y>0 or x>2.75 else .884
    if y<.35 and x<2.6:
        x-=.27*fade(-.3,-7.8,y)
        width+=.06*fade(-1,-6.5,y)
        # Feet turned out very slightly.
        theta=.222*fade(-5.8,-7.65,y)
        dx,dz=x-1.7,z-.08
        x,z=1.7+dx*cos(theta)+dz*sin(theta),.08-dx*sin(theta)+dz*cos(theta)
    # Shallow relief for the muscle illustration. No extra geometry.
    if .68<z and 2.05<y<5.85 and x<1.95:
        upper=math.exp(-((x-.74)/.79)**2-((y-5.02)/.466)**2)
        mid=math.exp(-((x-.3)/.38)**2-((y-3.64)/1.04)**2)
        z+=fade(.68,1.14,z)*(.134*upper+(.09+.025*cos((y-3.702)*11.7))*mid)
    return (sign*x*width,y,(z-.27)*.88+.19)
body=[pose(v) for v in points]
if '--measure' in sys.argv:
    for y in [6.68,6.4,6.1,5.8,5.4,5,4.7,4.4,4.2,4,3.75,3.5,3.1,2.8,2.4,2.1,1.9,1.45,.7,.1,-.5,-1,-1.3,-1.7,-2,-2.5,-3,-3.5,-4,-4.5,-5,-5.5,-6,-7,-8]:
        xz=[]
        for f in quads:
            for i,j in zip(f,f[1:]+f[:1]):
                a,b=body[i],body[j]
                if a[1]<=y<b[1]:
                    t=(y-a[1])/(b[1]-a[1]);x=a[0]+t*(b[0]-a[0]);z=a[2]+t*(b[2]-a[2])
                    if x>=0:xz.append((x,z))
        parts=[]
        for x,z in sorted(xz):
            if not parts or x-parts[-1][-1][0]>.24:parts.append([])
            parts[-1].append((x,z))
        print(y,' '.join(f'{a[0][0]:.2f}-{a[-1][0]:.2f} ({min(z for _,z in a):.2f} {max(z for _,z in a):.2f})' for a in parts))
    sys.exit(0)
verts, lookup, tris = [], {}, []
def index(p,mat=0):
    key=tuple(round(q*3200) for q in p)+(mat,)
    if key not in lookup:
        lookup[key]=len(verts)
        verts.append(key)
    return lookup[key]
def face(v):
    for i in range(2,len(v)):
        tri=v[0],v[i-1],v[i]
        if len(set(tri))==3: tris.append(tri)
def strip(a,b):
    for k in range(len(a)):
        face([a[k-1],a[k],b[k],b[k-1]])
def clip(poly, h, below):
    out=[]
    for a,b in zip(poly[-1:]+poly[:-1],poly):
        inside=lambda p:(p[1]<=h) if below else (p[1]>=h)
        if inside(a)!=inside(b):
            t=(h-a[1])/(b[1]-a[1])
            out.append(tuple(x+(y-x)*t for x,y in zip(a,b)))
        if inside(b):out.append(b)
    return out
neck=set()
for q in quads:
    pts=[body[i] for i in q]
    pts=clip(pts,6.67,True)
    if not pts:continue
    if min(abs(p[0]) for p in pts)>2.42 and min(p[1] for p in pts)<.73:
        pts=clip(pts,.73,False)
        if not pts:continue
    if max(abs(p[0]) for p in pts)<2.36:
        # Discard everything covered by the shorts.
        pts=clip(pts,1.86,False) if pts[0][1]>.5 else clip(pts,-.94,True)
    face([index(p) for p in pts])
    for p in pts:
        if abs(p[1]-6.67)<1e-5:neck.add(index(p))
def turn(i):
    x,y,z,_=verts[i]
    return math.atan2(x,z-.17*3200)
ring=sorted(neck,key=turn)
angles=[turn(i) for i in ring]
# Close the neck smoothly. Separate rounded jaw and cranium, no facial mesh.
for y,r,mid,depth in [(6.79,.493,.195,.485),(7.07,.478,.196,.518),(7.42,.491,.16,.563),(7.74,.48,.18,.53),(7.91,0,.24,0)]:
    new=[index((r*sin(a),y,mid+depth*cos(a))) for a in angles]
    strip(ring,new);ring=new
def lathe(sections,x0=0,n=40):
    ring=None
    for y,width,z,depth,lift in sections:
        new=[]
        for j in range(n):
            a=2*pi*j/n
            new.append(index(((x0+width*sin(a))*1.11,y+lift*(1-cos(a))*.5,z+depth*cos(a)),1))
        if ring:strip(ring,new)
        ring=new
lathe([(7.04,0,.882,0,0),(7.056,.163,.797,.222,.16),(7.09,.279,.714,.34,.24),
       (7.12,.37,.624,.451,.33),(7.185,.448,.53,.566,.39),(7.32,.563,.433,.713,.305),
       (7.55,.658,.365,.79,.166),(7.77,.675,.363,.83,.095),(7.99,.679,.35,.87,.05),
       (8.20,.668,.346,.884,0),(8.4,.65,.34,.873,0),(8.58,.6,.33,.811,0),
       (8.75,.502,.325,.693,0),(8.89,.373,.315,.521,0),(8.989,.21,.31,.297,0),
       (9.028,.109,.307,.147,0),(9.04,0,.303,0,0)])
for sign in [-1,1]:
    lathe([(7.636+.229*sin(i*pi/12),.196*cos(i*pi/12),.485+.05*sin(i*pi/12),.226*cos(i*pi/12),0)
           for i in range(-6,7)],.685*sign,20)
# Rounded illustration hands. A continuous mitten shape and a separate
# curved thumb keep a clean silhouette even at mobile scale.
for side in (-1,1):
    for part in [
      [(-1.01,2.97,.695,0,0),(-.985,2.985,.685,.077,.185),
       (-.90,3.021,.679,.139,.296),(-.73,3.128,.677,.184,.388),
       (-.51,3.217,.675,.222,.455),(-.269,3.248,.666,.24,.497),
       (-.05,3.214,.66,.262,.52),(.25,3.124,.635,.292,.472),
       (.5,3.04,.566,.267,.348),(.687,3.027,.524,.226,.281),
       (.756,3.015,.51,.213,.26),(.81,2.996,.49,.17,.202),
       (.89,2.979,.472,.122,.146),(.95,2.967,.476,0,0)],
      [(-.286,2.731,1.032,0,0),(-.26,2.73,1.04,.084,.095),
       (-.18,2.72,1.03,.143,.152),(.036,2.733,1.01,.157,.174),
       (.215,2.818,.934,.178,.208),(.35,2.924,.849,.192,.197),
       (.453,3.003,.723,.183,.167),(.572,3.078,.641,.081,.063),(.605,3.079,.625,0,0)]]:
        old=None
        for h,cx,cz,rx,rz in part:
            row=[index((cx*side+rx*sin(t*pi/12),h,cz+rz*cos(t*pi/12))) for t in range(24)]
            if old:strip(old,row)
            old=row
# Tailored shorts. Leg tubes merge into a continuous waist along the inseam.
# Each ring uses an outer arc and a smaller inside arc.

def stitched(a,b,mirror,loop=False):
    for k in range(0 if loop else 1,len(a)):
        poly=[a[k-1],a[k],b[k],b[k-1]]
        face(poly[::-1] if mirror else poly)
# Width, front and back, leg blend and hem share an angular coordinate.
sections=[
    (-1.12,1.75,1.06,-.51,1,3),(-1.14,1.838,1.13,-.612,1,2),
    (-1.095,1.842,1.137,-.614,1,2),(-.98,1.830,1.137,-.614,1,2),
    (-.959,1.827,1.128,-.6,1,2),(-.934,1.832,1.135,-.613,1,2),
    (-.70,1.802,1.14,-.66,.94,2),(-.48,1.78,1.138,-.71,.83,2),
    (-.25,1.746,1.12,-.775,.67,2),(-.02,1.705,1.114,-.834,.43,2),
    (.23,1.67,1.116,-.889,.28,2),(.54,1.613,1.123,-.928,.19,2),
    (.81,1.56,1.14,-.95,.12,2),(1.18,1.493,1.132,-.9,.058,2),
    (1.52,1.42,1.126,-.816,.018,2),(1.73,1.365,1.129,-.747,0,2),
    (1.781,1.336,1.118,-.7,0,2),(1.8,1.329,1.129,-.687,0,3),
    (1.83,1.354,1.15,-.7,0,3),(1.87,1.355,1.152,-.699,0,3),
    (1.99,1.342,1.15,-.660,0,3),(2.033,1.336,1.147,-.65,0,3),
    (2.056,1.321,1.135,-.64,0,3),(2.049,1.222,1.03,-.52,0,3)]
for sign in [-1,1]:
    old=None
    for h,width,front,back,blend,mat in sections:
        current=[]
        for j in range(65):
            a=j*pi/64
            # The ring around each leg opens out to half the waist.
            theta0=(a*2-pi/2)
            hip_x=width*(sin(a)**.92)
            hip_z=(front+back)/2+(front-back)/2*math.copysign(abs(cos(a))**.92,cos(a))
            inseam=max(0,.166*(-.24-h)) if h<-.25 else 0
            leg_x=inseam+(width-inseam)*(.5+.5*sin(theta0))
            leg_z=(front+back)/2+(front-back)/2*cos(theta0)
            x=hip_x+blend*(leg_x-hip_x)
            z=hip_z+blend*(leg_z-hip_z)
            drape=.003+.013*fade(-1.15,.35,h)*fade(1.83,1.3,h) if mat==2 else 0
            fold=(.72*cos(19*a+1.02*h)+.45*sin(11*a-1.03*h)+.31*sin(27*a+h))*drape
            x+=fold*sin(a); z+=fold*cos(a)
            y=h+.178*sin(a)**4*fade(.3,-1.1,h)+.096*fade(1.1,2,h)*(1-cos(a))-.105*fade(.25,-1,h)
            # Encode circumferential position as a scalar for the piping.
            current.append(index((x*sign,y,z), round(8+j*3) if mat==2 else mat))
        if old:
            stitched(old,current,sign<0)
            if h<=-.25:
                seam=[old[-1],old[0],current[0],current[-1]]
                face(seam if sign>0 else seam[::-1])
        old=current
add_hair(index,strip)
print('mesh',len(verts),'vertices',len(tris),'triangles')
assert len(verts)<65536
with Path(__file__).with_name('figure.bin').open('wb') as f:
    f.write(struct.pack('<HH',len(verts),len(tris)))
    for v in verts:f.write(struct.pack('<hhhH',*v))
    for tri in tris:f.write(struct.pack('<HHH',*tri))


# Bake local muscle volume as displacements in the same pose as figure.bin.
# Keep the original surface (including atlas UVs) untouched. The extra input
# files are optional for rebuilding the base figure. All targets are hm08 CC0.
if '--relief' in sys.argv:
    strengths = {
        'torso-muscle-pectoral': .58, 'torso-muscle-dorsi': .46,
        'stomach-tone': .72, 'upperarm-shoulder-muscle': .94,
        'upperarm-muscle': .96, 'lowerarm-muscle': .83,
        'upperleg-muscle': .87, 'lowerleg-muscle': .50,
    }
    delta = {}
    for name, weight in strengths.items():
        for prefix in (('l-', 'r-') if 'arm' in name or 'leg' in name else ('',)):
            path = data / (prefix + name + '-incr.target')
            for line in path.read_text().splitlines():
                if not line.strip() or line.startswith('#'):
                    continue
                vertex, *movement = line.split()
                change = delta.setdefault(int(vertex), [0., 0., 0.])
                for k, value in enumerate(movement):
                    change[k] += weight * float(value)
    offsets = {}
    for original, movement in delta.items():
        x, y, z = body[original]
        index0 = lookup.get(tuple(round(q*3200) for q in (x, y, z)) + (0,))
        if index0 is None:
            continue
        # Fade under the shorts, at the neck and before the joint with the
        # illustrated hands. Clipped vertices and custom geometry stay put.
        if y < 0:
            mask = fade(-.95, -1.56, y) * fade(-6.85, -5.1, y)
        elif abs(x) > 1.75:
            mask = fade(1., 1.98, y)
        else:
            mask = fade(2.24, 3., y) * fade(6.44, 5.89, y)
        if not mask:
            continue
        # Use the local derivative so a muscle target cannot switch a vertex
        # into another limb's rotation or change the rest-pose clipping.
        moved = pose([p + .05 * d for p, d in zip(points[original], movement)])
        offset = [round((q - p) * 20 * mask * 400) for p, q in zip(body[original], moved)]
        assert max(map(abs, offset)) <= 127, (index0, body[original], offset)
        if any(offset):
            offsets[index0] = offset
    with Path(__file__).with_name('relief.bin').open('wb') as f:
        for i in range(max(offsets)+1):
            f.write(struct.pack('bbb', *offsets.get(i, (0, 0, 0))))
    print('muscle targets', len(offsets), 'vertices')
