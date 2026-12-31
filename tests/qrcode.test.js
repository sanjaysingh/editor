import { describe, it, expect } from 'vitest';
import qrcode from './load-qrcode.mjs';

describe('local QR encoder', () => {
  it('renders an SVG for a full join link', () => {
    const qr = qrcode(0, 'M');
    qr.addData('https://editor.sanjaysingh.net/?s=ABC-234#k=123-456');
    qr.make();
    const svg = qr.createSvgTag(4, 2);
    expect(svg).toContain('<svg');
    expect(qr.getModuleCount()).toBeGreaterThan(20);
  });
});
