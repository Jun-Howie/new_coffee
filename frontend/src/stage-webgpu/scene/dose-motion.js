import { BREWER_SCALE, DRIPPER_Y0, TABLE_Y } from './brew-layout.js';

export const DOSE_SECONDS = 13;
export const doseCupProfile = [[0,0],[.159,0],[.175,.014],[.190,.08],[.223,.355],[.229,.390],
  [.226,.402],[.218,.408],[.208,.401],[.206,.382],[.176,.090],[.158,.046],[0,.042]];

function smooth(a,b,t) {
  const u=Math.max(0,Math.min(1,(t-a)/(b-a)));
  return u*u*(3-2*u);
}
function held(t,a,b,c,d) {return smooth(a,b,t)*(1-smooth(c,d,t));}

// The bake and the teaching paws follow the same kinematic vessels.
export function sampleDoseVessels(p,cup) {
  const lift=held(p,.115,.253,.792,.881), carry=held(p,.225,.346,.705,.795);
  const roll=held(p,.30,.56,.64,.712), tip=held(p,.544,.59,.635,.674);
  const angle=1.57*roll+.59*tip+.038*tip*Math.sin(112*p), yaw=-.38*carry;
  cup.rotation.set(0,yaw,angle,'YXZ');
  const lipX=-.218*Math.cos(angle)-.394*Math.sin(angle);
  const lipY=-.218*Math.sin(angle)+.394*Math.cos(angle);
  // Clear the rim with the whole rotating vessel, including the heel on the return.
  const crossingHeight=DRIPPER_Y0+.088*BREWER_SCALE+.080;
  const lowest=Math.min(...doseCupProfile.map(([r,h])=>h*Math.cos(angle)-r*Math.abs(Math.sin(angle))));
  const clearanceY=crossingHeight-lowest, pourY=DRIPPER_Y0+.823-lipY;
  const aimedY=(pourY+clearanceY+Math.hypot(pourY-clearanceY,.026))*.5;
  const liftedY=TABLE_Y+(crossingHeight-TABLE_Y)*lift;
  cup.position.set(1.12*(1-carry)+(.190-lipX*Math.cos(yaw))*carry,
    liftedY*(1-carry)+aimedY*carry,
    -.13*(1-carry)+(.058+lipX*Math.sin(yaw))*carry);
  cup.updateMatrix();
  const t=p*DOSE_SECONDS;
  const tap=(start,width,amplitude) => {
    const u=Math.max(0,Math.min(1,(t-start)/width));
    return amplitude*Math.sin(Math.PI*u)**2*Math.sin(2*Math.PI*u);
  };
  return tap(9.71,.24,.068)+tap(10.08,.22,-.061)+tap(10.54,.29,.044);
}
