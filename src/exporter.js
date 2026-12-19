'use strict';
/** CSV + real XLSX (stored-zip, no dependencies) export of quantity history. */
const HEADERS = [['date','التاريخ'],['branch','الفرع'],['status_ar','حالة اليوم'],['product','المنتج'],['unit','الوحدة'],
  ['carryover','متبقي سابق'],['received','مستلم اليوم'],['transfer_in','تحويل وارد'],['available','إجمالي المتاح'],
  ['sold','مباع محسوب'],['waste_damaged','تالف'],['waste_broken','مكسور'],['waste_burnt','محروق'],
  ['waste_unfit','غير صالح'],['waste_internal','تذوق/داخلي'],['waste_adjustment','تسوية'],['adjustment_reason','سبب التسوية'],
  ['waste_total','إجمالي الهدر'],['transfer_out','تحويل صادر'],['remaining','متبقي نهائي'],
  ['entered_by','أدخلها'],['approved_by','اعتمد الإغلاق'],['note','ملاحظة']];
const cell = v => v===null||v===undefined?'':v;
const csvEsc = v => { const s=String(cell(v)); return /[",\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s; };
function toCsvRows(headers, rows) { // headers: [labels], rows: [[values]]
  return '\uFEFF' + [headers.map(csvEsc).join(','), ...rows.map(r=>r.map(csvEsc).join(','))].join('\r\n');
}
function toCsv(rows) {
  return toCsvRows(HEADERS.map(h=>h[1]), rows.map(r=>HEADERS.map(h=>r[h[0]])));
}
const CRC_TABLE = Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;return c>>>0;});
function crc32(buf){let c=0xFFFFFFFF;for(const b of buf)c=CRC_TABLE[(c^b)&0xFF]^(c>>>8);return (c^0xFFFFFFFF)>>>0;}
function zipStore(files) { // files: [{name, data:Buffer}]
  const chunks=[]; const central=[]; let offset=0;
  for (const f of files) {
    const name=Buffer.from(f.name); const crc=crc32(f.data);
    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0); local.writeUInt16LE(20,4); local.writeUInt16LE(0x0800,6);
    local.writeUInt32LE(crc,14); local.writeUInt32LE(f.data.length,18); local.writeUInt32LE(f.data.length,22);
    local.writeUInt16LE(name.length,26);
    chunks.push(local,name,f.data);
    const cen=Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50,0); cen.writeUInt16LE(20,4); cen.writeUInt16LE(20,6); cen.writeUInt16LE(0x0800,8);
    cen.writeUInt32LE(crc,16); cen.writeUInt32LE(f.data.length,20); cen.writeUInt32LE(f.data.length,24);
    cen.writeUInt16LE(name.length,28); cen.writeUInt32LE(offset,42);
    central.push(cen,name); offset += 30+name.length+f.data.length;
  }
  const cenBuf=Buffer.concat(central); const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(files.length,8); end.writeUInt16LE(files.length,10);
  end.writeUInt32LE(cenBuf.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...chunks,cenBuf,end]);
}
const xmlEsc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const colName = i => { let s=''; i++; while(i){const m=(i-1)%26; s=String.fromCharCode(65+m)+s; i=(i-m-1)/26;} return s; };
function toXlsx(rows) {
  return toXlsxRows(HEADERS.map(h=>h[1]), rows.map(r=>HEADERS.map(h=>r[h[0]])));
}
function toXlsxRows(headers, rows) {
  const all=[headers,...rows.map(r=>r.map(cell))];
  const sheetRows=all.map((r,ri)=>`<row r="${ri+1}">`+r.map((v,ci)=>{
    const ref=colName(ci)+(ri+1);
    return typeof v==='number' ? `<c r="${ref}"><v>${v}</v></c>`
      : `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>`;}).join('')+'</row>').join('');
  const files=[
    {name:'[Content_Types].xml',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)},
    {name:'_rels/.rels',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)},
    {name:'xl/workbook.xml',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="حركة الكميات" sheetId="1" r:id="rId1"/></sheets></workbook>`)},
    {name:'xl/_rels/workbook.xml.rels',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)},
    {name:'xl/worksheets/sheet1.xml',data:Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" rightToLeft="1"/></sheetViews><sheetData>${sheetRows}</sheetData></worksheet>`)},
  ];
  return zipStore(files);
}
module.exports={toCsv,toXlsx,toCsvRows,toXlsxRows,HEADERS};
