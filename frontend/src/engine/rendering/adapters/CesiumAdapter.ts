import { 
  Geometry, 
  GeometryAttribute, 
  ComponentDatatype, 
  PrimitiveType, 
  BoundingSphere, 
  Cartesian3,
  GeometryInstance, 
  ColorGeometryInstanceAttribute, 
  Color, 
  Primitive, 
  GroundPrimitive, 
  PerInstanceColorAppearance,
  GeometryPipeline
} from 'cesium';
import type { MeshData } from '../types';

/**
 * Ensures every (nx, ny, nz) triple in a normal buffer is finite and unit-length,
 * preventing Cesium's octEncode vertex compression from throwing
 * `DeveloperError: vector must be normalized.` on zero-length or degenerate normals.
 */
export function sanitizeUnitNormals(normals: ArrayLike<number>): Float32Array {
  const out = new Float32Array(normals.length);
  for (let i = 0; i + 2 < normals.length; i += 3) {
    const nx = normals[i];
    const ny = normals[i + 1];
    const nz = normals[i + 2];
    const len = Math.hypot(nx, ny, nz);
    if (Number.isFinite(len) && len > 1e-6) {
      out[i] = nx / len;
      out[i + 1] = ny / len;
      out[i + 2] = nz / len;
    } else {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 1;
    }
  }
  return out;
}

export class CesiumAdapter {
  /**
   * Translates flat positions and indices buffers into a Cesium.Geometry
   */
  public static buildGeometry(mesh: MeshData): Geometry {
    if (mesh.positions.length < 9 || mesh.indices.length < 3 || mesh.positions.length % 3 !== 0) {
      throw new Error('Invalid mesh buffer lengths for Cesium geometry');
    }
    for (let i = 0; i < mesh.positions.length; i++) {
      if (!Number.isFinite(mesh.positions[i])) {
        throw new Error('Non-finite vertex coordinate in mesh');
      }
    }
    const doublePositions = new Float64Array(mesh.positions);
    const uintIndices = new Uint32Array(mesh.indices);

    const attributes: any = {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE,
        componentsPerAttribute: 3,
        values: doublePositions
      })
    };
    // Explicit (hard-edge) normals from the generator / creaseNormals: sanitized so octEncode never fails
    if (mesh.normals && mesh.normals.length === mesh.positions.length) {
      attributes.normal = new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: sanitizeUnitNormals(mesh.normals)
      });
    }

    // Calculate bounding sphere manually to bypass typing definition errors
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < doublePositions.length; i += 3) {
      const x = doublePositions[i];
      const y = doublePositions[i + 1];
      const z = doublePositions[i + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const centerZ = (minZ + maxZ) / 2;

    let maxDistSq = 0;
    for (let i = 0; i < doublePositions.length; i += 3) {
      const distSq = (doublePositions[i] - centerX) ** 2 + 
                     (doublePositions[i+1] - centerY) ** 2 + 
                     (doublePositions[i+2] - centerZ) ** 2;
      if (distSq > maxDistSq) maxDistSq = distSq;
    }
    const radius = Math.sqrt(maxDistSq);

    const center = new Cartesian3(centerX, centerY, centerZ);
    const boundingSphere = new BoundingSphere(center, radius);

    const geometry = new Geometry({
      attributes,
      indices: uintIndices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere
    });

    if (attributes.normal) return geometry;
    try {
      const computed = GeometryPipeline.computeNormal(geometry);
      const nAttr = (computed.attributes as { normal?: { values?: ArrayLike<number> } }).normal;
      if (nAttr?.values) {
        nAttr.values = sanitizeUnitNormals(nAttr.values);
      }
      return computed;
    } catch (e) {
      return geometry;
    }
  }

  /**
   * Converts MeshData into a low-level, ground-clamped Cesium GroundPrimitive
   */
  public static convertMeshToGroundPrimitive(mesh: MeshData, objectId: string): GroundPrimitive {
    const geometry = this.buildGeometry(mesh);
    const colorAttribute = ColorGeometryInstanceAttribute.fromColor(
      Color.fromCssColorString(mesh.material.color)
    );

    const instance = new GeometryInstance({
      geometry,
      attributes: {
        color: colorAttribute
      },
      id: objectId
    });

    const isTranslucent = mesh.material.color.startsWith('rgba') || mesh.material.color.length > 7;

    return new GroundPrimitive({
      geometryInstances: instance,
      appearance: new PerInstanceColorAppearance({
        flat: true,
        translucent: isTranslucent
      }),
      asynchronous: false
    });
  }

  /**
   * Converts MeshData into a low-level elevated Cesium Primitive
   */
  public static convertMeshToPrimitive(mesh: MeshData, objectId: string): Primitive {
    const geometry = this.buildGeometry(mesh);
    const colorAttribute = ColorGeometryInstanceAttribute.fromColor(
      Color.fromCssColorString(mesh.material.color)
    );

    const instance = new GeometryInstance({
      geometry,
      attributes: {
        color: colorAttribute
      },
      id: objectId
    });

    const isTranslucent = mesh.material.color.startsWith('rgba') || mesh.material.color.length > 7;

    return new Primitive({
      geometryInstances: instance,
      appearance: new PerInstanceColorAppearance({
        flat: false,
        translucent: isTranslucent
      }),
      asynchronous: false
    });
  }
}
