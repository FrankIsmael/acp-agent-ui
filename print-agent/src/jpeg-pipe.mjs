const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const MAX_BUFFER = 2 * 1024 * 1024;

/** Junta los JPEG que ffmpeg escribe seguidos en stdout (`image2pipe` + mjpeg). */
export function jpegPipe(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buf = buf.length ? Buffer.concat([buf, incoming]) : incoming;
    for (;;) {
      const start = buf.indexOf(SOI);
      if (start < 0) {
        buf = buf.length && buf[buf.length - 1] === 0xff ? buf.subarray(buf.length - 1) : Buffer.alloc(0);
        return;
      }
      if (start > 0) buf = buf.subarray(start);
      const end = buf.indexOf(EOI, 2);
      if (end < 0) {
        if (buf.length > MAX_BUFFER) buf = Buffer.alloc(0);
        return;
      }
      onFrame(Buffer.from(buf.subarray(0, end + 2)));
      buf = buf.subarray(end + 2);
    }
  };
}
