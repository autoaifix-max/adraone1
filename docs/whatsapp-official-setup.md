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

## مسار Telnyx Coexistence (معتمد 2026-12-21، المحوّل مبني ومختبر محلياً)

يبقى رقم المتجر في تطبيق WhatsApp Business، وأدرى يرسل ويستقبل عبر Telnyx.
المحوّل في الكود: `POST /api/whatsapp/telnyx/webhook` يتحقق من توقيع
Ed25519 (`telnyx-signature-ed25519` و`telnyx-timestamp`، نافذة 5 دقائق)
بـ`TELNYX_PUBLIC_KEY`، و`message.received` يدخل محادثة الطلب، و`message.echo`
(رد يدوي من التطبيق) يُسجل دون رد آلي، وحالات التسليم تحدّث السجل،
والتكرار ممنوع بمعرّف رسالة المزود. الإرسال عبر
`POST https://api.telnyx.com/v2/messages/whatsapp` نصاً وقالباً، بحد شهري
`whatsapp_monthly_limit` ومفتاح `whatsapp_order_enabled` للمحادثة الآلية،
ورجوع لروابط wa.me عند الإيقاف أو بلوغ الحد أو الفشل.

متغيرات Vercel Production فقط (لا قيم في الكود أو git):
`TELNYX_API_KEY` و`TELNYX_PUBLIC_KEY` و`TELNYX_MESSAGING_PROFILE_ID`
واختيارياً `TELNYX_WHATSAPP_FROM` و`TELNYX_WEBHOOK_URL` و`ADRA_WHATSAPP_ORG_SLUG`.
عند ضبط `TELNYX_API_KEY` يختار أدرى Telnyx؛ بدونه يبقى مسار Meta المباشر،
وبدون الاثنين روابط wa.me فقط. دون `TELNYX_PUBLIC_KEY` يرد Webhook بـ501 صراحة.

الربط الفعلي لم يتم بعد: يحتاج حساب Telnyx مدفوعاً وتحققاً كتابياً من الدعم
قبل الشحن، ثم Embedded Signup بخيار coexistence من بوابة Telnyx واختيار
«Don't share chats»، وإسناد الرقم لملف مراسلة Webhook على
`https://adraone.vercel.app/api/whatsapp/telnyx/webhook`، وانتظار حالة
`active`، واعتماد القوالب العربية، واختبار قبول برقم المالك قبل العملاء.
الخطة الكاملة: `workspace/goals/adra/files/خطوات-ربط-Telnyx-واتساب-الأعمال-2026-12-21.md`.
