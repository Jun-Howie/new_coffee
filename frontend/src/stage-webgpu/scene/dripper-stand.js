import { BREWER_SCALE } from './brew-layout.js';

// In the approved GLB the ring axis sits 166 mm above the tabletop and the
// circular tube has 3.2 mm radius. The walnut foot has its bearing face at y=0.
export const STAND_SEAT_HEIGHT = (.166 + .0032) * BREWER_SCALE;

export function fitDripperStand(T, model) {
  const ring = model.getObjectByName('Dripper_support_ring');
  const arm = model.getObjectByName('Round_horizontal_arm');
  const ferrule = model.getObjectByName('Arm_ferrule');
  if (!ring || !arm || !ferrule) throw new Error('滤杯架缺少托环或连接横臂');
  // The ferrule is thicker than the ring tube. Mount the original arm just
  // below the tube centre so only the support ring meets the wooden foot.
  arm.position.y -= .0023;
  ferrule.position.y -= .0023;
  model.rotation.y = Math.PI / 2;
  model.scale.setScalar(BREWER_SCALE);
  model.position.set(-ring.position.x, 0, -ring.position.z)
    .multiplyScalar(BREWER_SCALE).applyQuaternion(model.quaternion);
  model.traverse(mesh => {
    if (mesh.isMesh) mesh.castShadow = mesh.receiveShadow = true;
  });
  // Stage formations and flight use the vertical projection of the ring as
  // their anchor. Keep the GLB's offset mast under this shared, unscaled root.
  const dock = new T.Group();
  dock.name = 'Y-foot dripper stand';
  dock.add(model);
  return dock;
}
