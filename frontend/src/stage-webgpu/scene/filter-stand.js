import { BREWER_SCALE } from './brew-layout.js';

export function dressFilterStand(T, model, stock, dryMaterial) {
  const rack = new T.Group();
  rack.name = 'Maple filter-paper stand';
  model.scale.setScalar(BREWER_SCALE);
  // COLOR_0 contains the fixed stock's Cycles bake in rack-local space.
  // Sharing the grain map keeps the loose sheet and its neighbours the same kraft.
  stock.material.dispose();
  stock.material = dryMaterial.clone();
  stock.material.vertexColors = true;
  stock.material.side = T.DoubleSide;
  stock.name = 'Folded filters remaining in stand';
  model.add(stock);
  model.traverse(mesh => {
    if (mesh.isMesh) mesh.castShadow = mesh.receiveShadow = true;
  });
  rack.add(model);
  return rack;
}
