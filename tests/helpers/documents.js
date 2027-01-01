'use strict';
// Small Office files and PDFs, written here so that what is in them is known to the byte.
const zlib = require('node:zlib');

/** A zip of the given parts, each packed unless `packed` is false. `flags`: 1 marks the parts as locked with a password. */
function zip(parts, { packed = true, flags = 0 } = {}) {
  const files = [];
  const list = [];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const plain = Buffer.from(text);
    const data = packed ? zlib.deflateRawSync(plain) : plain;
    const title = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(flags, 6); local.writeUInt16LE(packed ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(plain.length, 22); local.writeUInt16LE(title.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(flags, 8); central.writeUInt16LE(packed ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(plain.length, 24); central.writeUInt16LE(title.length, 28); central.writeUInt32LE(at, 42);
    files.push(local, title, data); list.push(central, title);
    at += 30 + title.length + data.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(names.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, names, end]);
}

const KIND = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
/** The relations of a part: { id: [kind, target] }. */
const relations = given => `<?xml version="1.0"?><Relationships>${Object.entries(given).map(([id, [kind, target]]) => `<Relationship Id="${id}" Type="${KIND}${kind}" Target="${target}"/>`).join('')}</Relationships>`;
const root = target => ({ '_rels/.rels': relations({ r1: ['officeDocument', target] }) });

const word = (body, parts = {}, related = {}) => ({ ...root('word/document.xml'), 'word/_rels/document.xml.rels': relations(related), 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`, ...parts });

/** A PDF with these objects (each a string or a Buffer), the first its catalog. */
function pdf(objects) {
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let at = parts[0].length;
  objects.forEach((object, i) => {
    const data = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
    offsets.push(at); at += data.length; parts.push(data);
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(one => String(one).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}
const stream = (dictionary, data) => Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`), Buffer.from(data), Buffer.from('\nendstream')]);

/** A PDF of pages, each a list of lines, or { image: [red, green, blue], rotate } for a scan of one colour in two strips with a white half. */
function pdfOf(pages) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  const add = object => { objects.push(object); return objects.length; };
  for (const page of pages) {
    if (Array.isArray(page)) {
      const content = add(stream('', `BT /F1 12 Tf 14 TL 20 180 Td ${page.map(line => `(${line.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`));
      kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`));
    } else {
      const strip = color => add(stream('/Type /XObject /Subtype /Image /Width 30 /Height 10 /ColorSpace /DeviceRGB /BitsPerComponent 8', Buffer.from(Array.from({ length: 300 }, () => color).flat())));
      const upper = strip(page.image), lower = strip([255, 255, 255]);
      const content = add(stream('', 'q 300 0 0 100 0 100 cm /A Do Q q 300 0 0 100 0 0 cm /B Do Q'));
      kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Rotate ${page.rotate ?? 0} /Resources << /XObject << /A ${upper} 0 R /B ${lower} 0 R >> >> /Contents ${content} 0 R >>`));
    }
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.map(kid => kid + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
  return pdf(objects);
}

module.exports = { zip, relations, root, word, pdfOf };
