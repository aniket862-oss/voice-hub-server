# VoiceHub Backend Server (Discord-style)

यह **zero-dependency Node.js** बैकएंड सर्वर है—इसमें अलग से `npm install` करने की ज़रूरत नहीं है।

## क्या-क्या शामिल है
* **Auth:** Register / Login (`scrypt` salted password hashing + HMAC-SHA256 JWT)
* **Servers & Invites:** सर्वर बनाना, `inviteCode` से दूसरे यूज़र को जोड़ना, मेंबर लिस्ट और ऑनलाइन स्टेटस
* **Channels:** Text और Voice चैनल्स बनाना
* **Live Chat:** REST इतिहास + लाइव WebSocket ब्रॉडकास्ट + typing इंडिकेटर + मैसेज डिलीट
* **Voice Signaling:** `voice:join`, `voice:leave`, `voice:state` (mute/deafen) + WebRTC `rtc:offer` / `rtc:answer` / `rtc:ice` रिले
* **Built-in Web Console:** `http://localhost:3000` खोलकर Chrome से ही Android ऐप के साथ लाइव चैट टेस्ट करें

## अपने कंप्यूटर पर कैसे चलाएँ
```powershell
cd C:\Users\ABHIS\.gemini\antigravity\scratch\voicehub-server
node server.js
```

## Android ऐप से कनेक्ट करने का URL
* **Android Emulator:** `http://10.0.2.2:3000` और `ws://10.0.2.2:3000/ws?token=<JWT>`
* **असली फ़ोन (एक ही Wi-Fi पर):** `http://<PC-IP>:3000` (सर्वर स्टार्ट होने पर कंसोल में आपका सही IP प्रिंट होगा)

## टेस्ट कैसे चलाएँ
```powershell
node test/verify.mjs
```

## ऑनलाइन होस्ट करने के लिए
`Dockerfile` तैयार है—इस फ़ोल्डर को GitHub पर डालकर **Render / Railway / VPS** पर सीधे डिप्लॉय कर सकते हैं।
`JWT_SECRET` एनवायरनमेंट वेरिएबल सेट करना न भूलें।
