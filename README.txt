NEXORA GELİŞTİRİLMİŞ PAKET
==========================

İÇERİK
- server.js
- package.json
- public/index.html
- public/style.css
- public/app.js

KURULUM (Windows)
1. Mevcut arama klasörünün bir kopyasını al.
2. nexora.db dosyasını silme. İstersen önce ayrıca yedekle.
3. ZIP içindeki server.js ve package.json dosyalarını proje köküne kopyala.
4. ZIP içindeki public klasörünü mevcut public klasörünün yerine koymadan önce
   eski public klasörünü public_eski adıyla yedekle.
5. Komut İstemi'nde proje klasörüne gir:
   cd /d "%USERPROFILE%\OneDrive\Desktop\arama"
6. Bağımlılıkları yükle:
   npm install
7. Sunucuyu başlat:
   npm start
8. Tarayıcıda yalnızca şu adresi aç:
   http://localhost:3000

ÖNEMLİ
- Mevcut nexora.db dosyası korunur. Yeni oda tabloları otomatik eklenir.
- İlk çalıştırmadan önce tüm proje klasörünü yedeklemek en güvenli yöntemdir.
- Oda mesajları veritabanında saklanır ve aynı oda koduyla odaya katılan kişilere
  son 100 mesaj gösterilir. Oda üyeliği çevrimiçi bağlantılarla sınırlıdır.
- Davet kabul edilince davet edilen kişi otomatik olarak odaya katılır.
- Odalar iki kişiliktir. Sunucu yeniden başlasa bile oda kaydı/verisi veritabanında
  kalır; fakat yeniden bağlanmak için aynı oda kodu kullanılmalıdır.
- Sesli/görüntülü bağlantı bazı ağlarda TURN sunucusu gerektirebilir.
- Bu paket geliştirme/öğrenme sürümüdür; herkese açık kullanıma hazır güvenlik
  denetiminden geçmiş bir sosyal ağ değildir. Gerçek kullanıcı verileriyle
  internete açmadan önce bir yetişkinin yardımıyla güvenlik incelemesi yap.
- Ollama yalnızca NEXORA sunucusunun çalıştığı makinede erişilebilir yerel kurulum
  varsa çalışır. Render üzerindeki sunucu, ev bilgisayarındaki Ollama'ya erişemez.
