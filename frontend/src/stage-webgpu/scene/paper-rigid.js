// The baked body is expressed in the glass dripper's local metres, Y up.
// All three paper meshes share this transform, including the crimped margin.
export function createRigidPaper(T,paper,dripper,cache) {
  const {start,release,seat,fps,frames}=cache;
  if(cache.version!==1 || !Number.isFinite(fps) || fps<=0 || frames.length<2
    || !(start<release && release<=seat) || frames.some(row=>row.length!==7 || row.some(n=>!Number.isFinite(n)))) {
    throw new Error('滤纸刚体轨迹格式有误');
  }
  const guideSeat={...paper.position,yaw:paper.rotation.y};
  const position=new T.Vector3(), orientation=new T.Quaternion(), next=new T.Quaternion();
  function sample(t) {
    const f=T.MathUtils.clamp((t-start)*fps,0,frames.length-1);
    const index=Math.floor(f), fraction=f-index, a=frames[index], b=frames[Math.min(index+1,frames.length-1)];
    position.set(T.MathUtils.lerp(a[0],b[0],fraction),T.MathUtils.lerp(a[1],b[1],fraction),T.MathUtils.lerp(a[2],b[2],fraction));
    orientation.fromArray(a,3).slerp(next.fromArray(b,3),fraction).normalize();
  }
  function apply(t) {
    sample(t);
    paper.position.copy(position).multiply(dripper.scale).applyQuaternion(dripper.quaternion).add(dripper.position);
    paper.quaternion.multiplyQuaternions(dripper.quaternion,orientation);
  }
  // Establish the settled mounting pose for rinsing and every later lesson.
  apply(Infinity);
  return {
    start,release,seat,guideSeat,apply,
    materialPointAt(localPoint,t) {
      sample(t);
      return dripper.localToWorld(localPoint.clone().applyQuaternion(orientation).add(position));
    },
  };
}
