import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let app: any;
let dom: JSDOM;
let resized: ResizeObserverCallback;
let disconnect: ReturnType<typeof vi.fn>;

beforeEach(() => {
  dom = new JSDOM('<div id="preview"></div>', { runScripts: 'outside-only' });
  const source = readFileSync(join(process.cwd(), 'src/web/public/panels-ui.js'), 'utf8');
  app = dom.window.eval(`class CodemanApp {}\n${source}\nnew CodemanApp();`);
  disconnect = vi.fn();
  dom.window.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      resized = callback;
    }

    observe() {}
    unobserve() {}
    disconnect = disconnect;
  };
});

afterEach(() => {
  app._disposeFilePreviewImage?.();
  dom.window.close();
});

function mount(width: number, height: number, imageWidth: number, imageHeight: number, release?: () => void) {
  const body = dom.window.document.querySelector('#preview')!;
  app._renderFilePreviewImage(body, '/preview.png', 'example.png', release);
  const stage = body.querySelector<HTMLElement>('.document-preview-stage')!;
  const image = body.querySelector<HTMLImageElement>('img')!;
  const resize = (newWidth: number, newHeight: number) => {
    Object.defineProperties(stage, {
      clientWidth: { configurable: true, value: newWidth },
      clientHeight: { configurable: true, value: newHeight },
    });
  };
  resize(width, height);
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: imageWidth },
    naturalHeight: { configurable: true, value: imageHeight },
  });
  image.dispatchEvent(new dom.window.Event('load'));

  let time = 1000;
  const pointer = (type: string, id: number, x: number, y: number) => {
    const event = new dom.window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
    Object.defineProperties(event, { pointerId: { value: id }, timeStamp: { value: (time += 20) } });
    stage.dispatchEvent(event);
  };
  const tap = (x: number, y: number) => {
    pointer('pointerdown', 1, x, y);
    pointer('pointerup', 1, x, y);
  };
  return { stage, image, resize, pointer, tap };
}

const transform = (x: number, y: number, zoom: number) =>
  `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${zoom})`;
const notifyResize = () => resized([], {} as ResizeObserver);

describe('file preview image fit', () => {
  it('fits a tall image at load and refits on resize', () => {
    const { image, resize } = mount(400, 300, 400, 800);
    expect(image.style.transform).toBe(transform(0, 0, 0.375));
    resize(300, 200);
    notifyResize();
    expect(image.style.transform).toBe(transform(0, 0, 0.25));
  });

  it('waits for measurable dimensions', () => {
    const { image, resize, stage } = mount(0, 0, 400, 800);
    expect(stage.classList.contains('is-ready')).toBe(false);
    resize(300, 200);
    notifyResize();
    expect(image.style.transform).toBe(transform(0, 0, 0.25));
  });

  it('pinches around the midpoint and clamps one-finger dragging to the image edges', () => {
    const { image, pointer } = mount(400, 300, 400, 300);
    pointer('pointerdown', 1, 150, 100);
    pointer('pointerdown', 2, 250, 100);
    pointer('pointermove', 1, 100, 100);
    pointer('pointermove', 2, 300, 100);
    expect(image.style.transform).toBe(transform(0, 50, 2));
    pointer('pointerup', 1, 100, 100);
    pointer('pointermove', 2, 5000, 5000);
    expect(image.style.transform).toBe(transform(200, 150, 2));
    pointer('pointermove', 2, -5000, -5000);
    expect(image.style.transform).toBe(transform(-200, -150, 2));
    pointer('pointerup', 2, -5000, -5000);
  });

  it('double-taps to zoom and fit, with limits and cancellation', () => {
    const { image, pointer, tap } = mount(400, 300, 400, 300);
    tap(200, 150);
    expect(image.style.transform).toBe(transform(0, 0, 1));
    tap(200, 150);
    expect(image.style.transform).toBe(transform(0, 0, 2.5));
    pointer('pointerdown', 1, 100, 150);
    pointer('pointerdown', 2, 300, 150);
    pointer('pointermove', 2, 2000, 150);
    expect(image.style.transform).toContain('scale(4)');
    pointer('pointermove', 2, 110, 150);
    expect(image.style.transform).toBe(transform(0, 0, 1));
    pointer('pointercancel', 1, 100, 150);
    pointer('lostpointercapture', 2, 110, 150);
    tap(200, 150);
    tap(200, 150);
    expect(image.style.transform).toBe(transform(0, 0, 2.5));
    tap(200, 150);
    tap(200, 150);
    expect(image.style.transform).toBe(transform(0, 0, 1));
  });

  it('keeps manual zoom on resize and releases the previous image on replacement', () => {
    const release = vi.fn();
    const { image, resize, tap } = mount(400, 300, 400, 300, release);
    tap(200, 150);
    tap(200, 150);
    resize(300, 200);
    notifyResize();
    expect(image.style.transform).toBe(transform(0, 0, 2.5));
    const next = mount(800, 600, 400, 300);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(next.image.style.transform).toBe(transform(0, 0, 1));
  });
});
