import { describe, expect, it } from 'vitest';
import { estimateVram, lookupVramGb } from './detect';

describe('lookupVramGb', () => {
  it('treats an unqualified RTX 3060 as the 8 GB variant with low confidence', () => {
    expect(
      lookupVramGb(
        'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      ),
    ).toEqual({ vramGb: 8, confident: false });
  });

  it('recognizes the RTX 3060 12 GB variant', () => {
    expect(lookupVramGb('NVIDIA GeForce RTX 3060 12GB')).toEqual({
      vramGb: 12,
      confident: true,
    });
  });

  it('treats an unqualified GTX 1060 as the 3 GB variant with low confidence', () => {
    expect(lookupVramGb('NVIDIA GeForce GTX 1060')).toEqual({
      vramGb: 3,
      confident: false,
    });
  });

  it('recognizes the GTX 1060 6 GB variant', () => {
    expect(lookupVramGb('NVIDIA GeForce GTX 1060 6GB')).toEqual({
      vramGb: 6,
      confident: true,
    });
  });
});

describe('estimateVram', () => {
  it('caps a high renderer estimate when adapter limits are minimal', () => {
    expect(
      estimateVram('NVIDIA GeForce RTX 4090', {
        maxBufferSize: 256 * 1024 * 1024,
      }),
    ).toEqual({ vramGb: 4, confident: false });
  });

  it('uses the storage ceiling when the buffer ceiling is absent', () => {
    expect(
      estimateVram('NVIDIA GeForce RTX 4090', {
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
      }),
    ).toEqual({ vramGb: 8, confident: false });
  });

  it('does not raise or lower a confident estimate when limits are generous', () => {
    expect(
      estimateVram('NVIDIA GeForce RTX 3060 12GB', {
        maxBufferSize: 2 * 1024 * 1024 * 1024,
        maxStorageBufferBindingSize: 1024 * 1024 * 1024,
      }),
    ).toEqual({ vramGb: 12, confident: true });
  });
});
