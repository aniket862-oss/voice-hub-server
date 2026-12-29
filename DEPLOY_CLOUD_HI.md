# VoiceHub सर्वर को इंटरनेट पर फ्री होस्ट करने का तरीका (Render)

जब आपका सर्वर इंटरनेट (`https://...`) पर चल जाएगा, तो आपके दोस्त **किसी भी नेटवर्क (Jio, Airtel, Wi-Fi, दूसरे शहर)** से सीधे कनेक्ट कर पाएंगे — लैपटॉप चालू रखने की ज़रूरत नहीं पड़ेगी।

## स्टेप 1: सर्वर को GitHub पर डालें
1. GitHub पर एक नया **Private** repo बनाएँ (जैसे `voicehub-server`)।
2. इस फ़ोल्डर (`voicehub-server`) की फ़ाइलें उसमें अपलोड कर दें (`data/` और `.env` `.gitignore` की वजह से सुरक्षित बाहर रहेंगी)।

## स्टेप 2: Render पर Deploy करें
1. [render.com](https://render.com) पर लॉगिन करें।
2. **New +** → **Blueprint** चुनें और अपना `voicehub-server` GitHub repo सेलेक्ट करें।
3. Render अपने-आप [render.yaml](./render.yaml) और [Dockerfile](./Dockerfile) पढ़ लेगा — **Apply** दबाएँ।
4. 1–2 मिनट में आपको एक लाइव URL मिलेगा, जैसे:
   `https://voicehub-server-xxxx.onrender.com`

## स्टेप 3: Android ऐप में URL जोड़ें
1. `MainActivity.kt` में सबसे ऊपर `FIXED_SERVER_URL` वाली **एक लाइन** बदल दें:
   ```kotlin
   private const val FIXED_SERVER_URL = "https://voicehub-server-xxxx.onrender.com"
   ```
2. ऐप को दोबारा **Build APK(s)** करें — ऐप अपने-आप `https://` और `wss://` (एन्क्रिप्टेड कनेक्शन) इस्तेमाल करने लगेगा!

> **जरूरी नोट्स:**
> - Render Free plan 15 मिनट तक कोई यूज़र न हो तो स्लीप हो जाता है; पहली रिक्वेस्ट 30–50 सेकंड ले सकती है।
> - Free plan में फ़ाइल सिस्टम रीस्टार्ट पर रीसेट हो सकता है — स्थायी डेटा रखने के लिए Render Persistent Disk या PostgreSQL/Supabase जोड़ें।
> - अलग-अलग मोबाइल डेटा (Jio/Airtel) पर वीडियो/ऑडियो कॉल 100% कनेक्ट हों, इसके लिए आगे **TURN server** (जैसे Metered.ca फ्री टियर) जोड़ा जा सकता है।
