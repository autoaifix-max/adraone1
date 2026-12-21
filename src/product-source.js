'use strict';
/** Owner operating rule (2026-12-21): labs produce/dispatch only grape
 * leaves, malfouf and mahashi. Boxes are packed at branches from loose
 * pieces, fatta is produced at branches, and kubba is branch refrigerated
 * stock. Store/cashier catalog and prices are unchanged. */
const LAB_CATEGORIES = ['ورق عنب','ملفوف','محاشي'];
const BRANCH_SOURCES = {
  'بوكسات': {
    source_type:'branch_packing',
    source_ar:'تغليف بالفرع من الحبات المتاحة',
    received_label:'مغلف بالفرع',
    note:'تُدخل الحبات السائبة بعد التغليف، والبوكسات المغلفة منفصلة؛ لا تُحسب الحبة مرتين.',
  },
  'فتة': {
    source_type:'branch_production',
    source_ar:'إنتاج بالفرع',
    received_label:'منتج بالفرع',
    note:'الفتة تُنتج في الفرع ولا تأتي من المعمل.',
  },
  'كبة': {
    source_type:'branch_refrigerated',
    source_ar:'مخزون مبرد بالفرع',
    received_label:'وارد للمخزون المبرد بالفرع',
    note:'الكبة مخزون مبرد بالفرع: مرحّل + وارد للمخزون المبرد، ثم متبقٍ وهدر ومكسور عند الإغلاق.',
  },
};
const categoryOf = product => String(product?.category || product || '').trim();
const isLabCategory = category => LAB_CATEGORIES.includes(categoryOf(category));
const isLabProduct = product => isLabCategory(categoryOf(product));
function productSource(product) {
  const category = categoryOf(product);
  if (isLabCategory(category)) return {
    source_type:'lab', source_ar:'من المعمل', received_label:'مستلم من المعمل',
    lab_allowed:true, note:'إنتاج وخرج المعمل لهذه الفئة فقط مع ورق العنب والملفوف والمحاشي.',
  };
  const branch = BRANCH_SOURCES[category];
  if (branch) return { ...branch, lab_allowed:false };
  return {
    source_type:'branch', source_ar:'تشغيل بالفرع', received_label:'وارد للفرع',
    lab_allowed:false, note:'غير مدرج في إنتاج أو خرج المعمل.',
  };
}
function assertLabProduct(product, context='المعمل') {
  if (isLabProduct(product)) return product;
  const source = productSource(product);
  const e = new Error(`${product?.name || 'هذا المنتج'} لا يدخل ${context}: ${source.source_ar}. المعمل لورق العنب والملفوف والمحاشي فقط`);
  e.code = 'VALIDATION';
  throw e;
}
const labProducts = products => (products || []).filter(isLabProduct);
module.exports = { LAB_CATEGORIES, BRANCH_SOURCES, categoryOf, isLabCategory,
  isLabProduct, productSource, assertLabProduct, labProducts };
