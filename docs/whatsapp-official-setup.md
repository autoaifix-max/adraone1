# واتساب الرسمي — تجهيز الربط فقط (غير مفعّل حياً)

الحالة: روابط `wa.me` تعمل برقم المتجر المضبوط من الإعدادات أو
`ADRA_WHATSAPP_NUMBER`. الإرسال الرسمي عبر WhatsApp Business API **غير مفعّل**
ولا يُدّعى تفعيله؛ شاشة «النمو والتشغيل ← واتساب الرسمي» و
`GET /api/whatsapp/setup` (إدارة عليا) يعرضان قائمة التحقق والخطوات دون أي
قيم سرية.

## ما يحتاجه أبو مانع للربط
1. حساب WhatsApp Business برقم المتجر وربطه بـMeta Business Suite.
2. تطبيق Meta + منتج WhatsApp والحصول على **Phone Number ID**.
3. **System User token** دائم من Meta Business.
4. اختيار **Verify Token** للـWebhook.
5. ضبط المتغيرات الثلاثة في Vercel Production فقط (لا في الكود ولا git):
   `WHATSAPP_TOKEN` و`WHATSAPP_PHONE_NUMBER_ID` و`WHATSAPP_VERIFY_TOKEN`.
6. تسجيل الـWebhook: `https://adraone.vercel.app/api/whatsapp/webhook`
   بنفس Verify Token والاشتراك في `messages`.
7. اعتماد قوالب رسائل Meta (تأكيد طلب/تذكير فتحة/طلب تقييم) — الرسائل
   خارج نافذة 24 ساعة تتطلب قوالب معتمدة.
8. اختبار إرسال لرقم أبو مانع أولاً، ثم تفعيل للعملاء بقرار صريح.

حتى اكتمال ذلك: `POST /api/whatsapp/send` يرد `whatsapp_not_configured`
بصدق، والـWebhook يرد 501، ورمز تحقق جوال العملاء (OTP) غير متاح — لذلك
تعريف العميل الحالي برقم الجوال + رمز تتبع طلب سابق (انظر README).
