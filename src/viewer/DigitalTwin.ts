import * as THREE from 'three';

export class DigitalTwin {
  readonly scene = new THREE.Scene();

  createFallback(): THREE.Group {
    const fallback = new THREE.Group();
    const palm = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.2, 1),
      new THREE.MeshStandardMaterial({ color: 0x668cff }),
    );
    fallback.add(palm);
    return fallback;
  }
}
