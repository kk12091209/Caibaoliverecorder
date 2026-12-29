"""Procedural solid hair for the two illustration profiles. Shares torso coordinates."""
from math import sqrt,sin,cos,pi

def add_hair(index, strip):
    # 201 shared cap, 202 short hair, 203 tied hair, 204 tie, 205 bun.
    def sweep(rows, material, n=18):
        # A tapered lock following a 3-D centreline and a fixed local frame.
        before=None
        for i,(x,y,z,a,b) in enumerate(rows):
            earlier=rows[max(0,i-1)]
            later=rows[min(len(rows)-1,i+1)]
            tx,ty,tz=[later[k]-earlier[k] for k in range(3)]
            mag=sqrt(tx*tx+ty*ty+tz*tz)
            tx/=mag;ty/=mag;tz/=mag
            m=sqrt(tx*tx+ty*ty)
            ux,uy=(ty/m,-tx/m) if m>.001 else (1,0)
            vx,vy,vz=-tz*uy,tz*ux,tx*uy-ty*ux
            ring=[]
            for j in range(n):
                angle=2*pi*j/n
                r=a*sin(angle);q=b*cos(angle)
                ring.append(index((x+r*ux-q*vx,y+r*uy-q*vy,z-q*vz),material))
            if before:strip(before,ring)
            before=ring
    def ball(center,radii,material,n=24):
        x,y,z=center
        a,b,c=radii
        sweep([(x,y+b*sin(i*pi/16),z,a*cos(i*pi/16),c*cos(i*pi/16)) for i in range(-8,9)],material,n)
    # Vary the hairline with the azimuth and tuck it into the head.
    last=None
    for step in range(-1,16):
        ring=[]
        for j in range(56):
            a=2*pi*j/56
            ridge=cos(a)
            start=1.56-.78*ridge
            if ridge>0:start+=.16*(.7+sin(3*a+.5))
            ang=start*(1-max(0,step)/15)
            scale=.83 if step<0 else 1
            ring.append(index((.825*sin(a)*sin(ang)*scale,8.135+1.034*cos(ang),.306+1.037*cos(a)*sin(ang)*scale),201))
        if last:strip(last,ring)
        last=ring
    # Short temple pieces that bridge the hairline to the ears.
    for s in [-1,1]:
        sweep([(.66*s,7.68,.65,0,0),(.675*s,7.95,.61,.082,.185),
               (.637*s,8.20,.56,.135,.355),(.56*s,8.53,.52,.202,.413),
               (.437*s,8.79,.456,.192,.318),(.23*s,8.984,.46,0,0)],201)
    # Short swept fringe and a small cowlick.
    sweep([(.45,8.63,.56,0,0),(.23,8.751,.718,.272,.384),(-.13,8.786,.751,.399,.422),
        (-.48,8.679,.758,.395,.43),(-.817,8.567,.654,.299,.344),(-1.048,8.62,.555,.16,.23),
        (-1.184,8.713,.514,0,0)],202)
    sweep([(.26,8.804,.754,0,0),(.14,8.736,.995,.25,.25),(-.22,8.593,1.05,.22,.218),
        (-.53,8.441,.932,.17,.19),(-.912,8.388,.754,.125,.153),(-1.113,8.453,.683,0,0)],202)
    sweep([(.168,8.963,.635,0,0),(.44,8.803,.599,.26,.35),(.687,8.64,.546,.29,.38),
        (.852,8.448,.445,.194,.33),(.98,8.19,.33,.045,.123),(1.089,8.237,.32,0,0)],202)
    sweep([(.22,8.92,.574,0,0),(.36,9.03,.535,.14,.17),(.319,9.142,.487,.146,.162),(.265,9.242,.445,.124,.141),
        (.12,9.334,.391,.08,.101),(-.012,9.386,.327,.054,.065),(-.178,9.415,.269,0,0)],202)
    sweep([(.304,8.782,.86,0,0),(.23,8.679,1.069,.165,.19),(.086,8.489,1.148,.114,.156),
        (-.17,8.249,1.267,0,0)],202)
    # Short, rounded side locks and curved central forelock.
    for s in [-1,1]:
        sweep([(.29*s,8.602,.35,0,0),(.53*s,8.6,.38,.301,.553),
               (.787*s,8.502,.354,.312,.401),(.944*s,8.375,.374,.206,.31),
               (1.057*s,8.232,.374,.102,.162),(1.107*s,8.08,.394,0,0)],202)
        sweep([(.37*s,8.83,.375,0,0),(.679*s,8.671,.51,.26,.42),
               (.95*s,8.59,.414,.175,.31),(1.12*s,8.574,.427,.109,.114),
               (1.207*s,8.631,.442,0,0)],202)
        ball((.763*s,8.17,.332),(.197,.364,.372),202,16)
    sweep([(.225,8.725,.901,0,0),(.019,8.656,1.11,.201,.196),(-.183,8.472,1.17,.18,.185),
           (-.211,8.358,1.245,.122,.136),(-.166,8.241,1.245,.108,.123),
           (-.039,8.17,1.226,0,0)],202)
    sweep([(.341,8.955,.571,0,0),(.387,9.067,.504,.069,.088),(.47,9.185,.398,.066,.092),
           (.45,9.318,.247,.045,.069),(.393,9.398,.212,0,0)],202)
    # Soft overlapping curl masses avoid a pointed silhouette.
    for s in [-1,1]:
        ball((.68*s,8.522,.383),(.38,.35,.587),202,20)
        ball((.842*s,8.276,.38),(.245,.282,.38),202,18)
    ball((-.212,8.812,.34),(.636,.39,.697),202)
    # High, compact bun so the neck and both shoulder blades stay clickable.
    ball((.043,9.034,-.38),(.475,.455,.475),205)
    ball((-.115,8.631,.59),(.64,.485,.674),203)
    ball((.043,9.109,-.217),(.449,.109,.534),204)
    sweep([(-.025,8.788,-.4,.285,.34),(0,8.95,-.32,.431,.44),
           (.058,9.03,-.29,.383,.391)],204,30)
    sweep([(.578,8.93,.415,0,0),(.308,8.81,.75,.27,.376),(.038,8.742,.944,.216,.228),
        (-.27,8.538,1.064,.168,.165),(-.545,8.368,.922,.14,.191),(-.724,8.136,.679,.09,.096),
        (-.783,7.72,.641,.049,.063),(-.715,7.469,.645,0,0)],203)
    sweep([(.049,8.9,.705,0,0),(.304,8.622,.945,.201,.196),(.587,8.356,.849,.135,.15),
        (.717,8.12,.717,.081,.105),(.805,7.751,.58,.044,.074),(.79,7.541,.615,0,0)],203)
    for s in [-1,1]:
        sweep([(.692*s,7.646,-.097,0,0),(.74*s,7.925,-.083,.087,.26),
               (.696*s,8.365,-.088,.124,.364),(.454*s,8.75,-.267,.205,.297),
               (.12*s,9.01,-.288,0,0)],203)
