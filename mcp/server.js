'use strict';
/** ADRA MCP Server (stdio, JSON-RPC 2.0) — read-only quantity-movement tools,
 * branch-scoped. Independent of POS/accounting: quantities only, no money.
 * Scope user via ADRA_MCP_USER_EMAIL (default owner). No write tools.
 * DB/seed/user are initialized lazily on first use (async data layer). */
const readline = require('node:readline');
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const { publicUserSafe } = require('./scope');
const mv = require('../src/movement');

let ctxPromise = null;
function context() {
  if (!ctxPromise) {
    ctxPromise = (async () => {
      const db = openDb();
      await seed(db);
      const user = await publicUserSafe(db, process.env.ADRA_MCP_USER_EMAIL || 'admin@durat.local');
      return { db, user };
    })();
    ctxPromise.catch(() => { ctxPromise = null; });
  }
  return ctxPromise;
}
const TOOLS = [
  { name:'adra_branch_day', description:'حركة كميات فرع في يوم: مرحل/مستلم/تحويلات/متاح/مباع محسوب/هدر/متبقٍ (قراءة فقط)',
    inputSchema:{type:'object',properties:{branch_slug:{type:'string'},date:{type:'string'}}} },
  { name:'adra_compare_branches', description:'مقارنة حركة الكميات بين الفروع المصرح بها',
    inputSchema:{type:'object',properties:{date:{type:'string'}}} },
  { name:'adra_top_products', description:'أكثر المنتجات حركة بالمباع المحسوب',
    inputSchema:{type:'object',properties:{date:{type:'string'},limit:{type:'number'}}} },
  { name:'adra_closing_status', description:'حالة إغلاق اليوم للفروع المصرح بها',
    inputSchema:{type:'object',properties:{date:{type:'string'}}} },
];
async function callTool(name,args={}) {
  const { db, user } = await context();
  const date=args.date||mv.today();
  const branch=args.branch_slug?await db.prepare('SELECT * FROM branches WHERE org_id=? AND slug=?').get(user.org_id,args.branch_slug):null;
  if(args.branch_slug&&!branch) throw new Error('فرع غير معروف');
  switch(name){
    case 'adra_branch_day': {
      const id=branch?.id||user.branches[0].id; const v=await mv.dayView(db,user,id,date);
      return {branch:v.day.branch,date,status:v.day.status_ar,totals:v.totals,
        lines:v.lines.map(l=>({product:l.product_name,unit:l.unit,carryover:l.carryover,received:l.received,
          transfer_in:l.transfer_in,available:l.available,sold:l.sold,waste:l.waste_total,
          transfer_out:l.transfer_out,remaining:l.closing_remaining})),source:v.source}; }
    case 'adra_compare_branches': {
      const d=await mv.dashboard(db,user,{from:date,to:date});
      return {date,rows:d.branches,unclosed:d.unclosed,source:d.source}; }
    case 'adra_top_products': {
      const d=await mv.dashboard(db,user,{from:date,to:date});
      return {date,rows:d.top_products.slice(0,args.limit||5),source:d.source}; }
    case 'adra_closing_status': {
      const rows=[];
      for (const b of user.branches) { const v=await mv.dayView(db,user,b.id,date);
        rows.push({branch:b.name_ar,status:v.day.status_ar}); }
      return {date,rows}; }
    default: throw new Error(`أداة غير معروفة: ${name}`);
  }
}
async function handle(msg){
  const reply=result=>({jsonrpc:'2.0',id:msg.id,result});
  try{
    if(msg.method==='initialize') return reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},
      serverInfo:{name:'adra-mcp',version:'0.2.0'}});
    if(msg.method==='notifications/initialized') return null;
    if(msg.method==='tools/list') return reply({tools:TOOLS});
    if(msg.method==='tools/call'){
      const out=await callTool(msg.params.name,msg.params.arguments||{});
      return reply({content:[{type:'text',text:JSON.stringify(out)}],structuredContent:out});
    }
    return {jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:`method not found: ${msg.method}`}};
  }catch(e){return {jsonrpc:'2.0',id:msg.id,error:{code:-32000,message:e.message}};}
}
if(require.main===module){
  const rl=readline.createInterface({input:process.stdin});
  process.stdout.on('error',()=>process.exit(0));
  rl.on('line',async line=>{if(!line.trim())return;const out=await handle(JSON.parse(line));if(out)process.stdout.write(JSON.stringify(out)+'\n');});
}
module.exports={handle,TOOLS};
