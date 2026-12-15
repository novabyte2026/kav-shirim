# מכולה אחת שמכילה הכול: השרת, yt-dlp, ffmpeg וספק ה-PO Token.
#
# למה ספק PO Token: בלעדיו יוטיוב מחזיר "Sign in to confirm you're not a bot"
# לכל בקשה שמגיעה מ-IP של דאטה-סנטר (כל שרת בענן). עם הספק הזה החילוץ
# עובד בלי עוגיות ובלי פרוקסי. הנוסחה הזאת מאומתת בייצור.

# לוקחים מהתמונה של bgutil רק את /app (הקוד המקומפל + node_modules).
# היא בנויה על node:26-bookworm-slim, ולכן גם שלנו - כדי שהמודול הבינארי
# canvas שבתוכה יתאים ל-Node שמריץ אותו.
FROM brainicism/bgutil-ytdlp-pot-provider:2.0.0-node AS pot

FROM node:26-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      python3 \
      python3-venv \
      ca-certificates \
      curl \
      unzip \
 && rm -rf /var/lib/apt/lists/* \
 # קישור סימבולי: בזמן ריצה ה-PATH לפעמים מצומצם ו-ffmpeg לא נמצא
 && ln -sf /usr/bin/ffmpeg /usr/local/bin/ffmpeg \
 && ln -sf /usr/bin/ffprobe /usr/local/bin/ffprobe \
 && ffmpeg -version | head -1

# Deno: מנוע JavaScript. yt-dlp חייב אותו כדי לפתור את אתגרי החתימה
# של יוטיוב (signature / n challenge). בלעדיו כל הפורמטים נחסמים
# והשגיאה היא "The page needs to be reloaded".
ADD https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip /tmp/deno.zip
RUN unzip -o /tmp/deno.zip -d /usr/local/bin \
 && chmod 755 /usr/local/bin/deno \
 && rm -f /tmp/deno.zip \
 && deno --version

# yt-dlp מותקן כחבילת פייתון רגילה (pip) ולא כקובץ zip יחיד: ה-zip מהדר
# מחדש את כל 1,045 המודולים שלו בכל הרצה (אין בו קבצים מהודרים), וזה עולה
# עשרות שניות על 0.1 מעבד. pip מהדר פעם אחת, כאן בבנייה.
# ה-nightly ולא ה-stable (--pre): תיקונים לשינויים של יוטיוב מגיעים לשם קודם.
# [default] כולל את yt-dlp-ejs (פותר אתגרי ה-JS מקומית, בלי להוריד מגיטהאב).
# ה-ADD של רשימת הגרסאות נבדק מחדש בכל בנייה: גרסה חדשה = התקנה מחדש.
ADD https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/SHA2-256SUMS /tmp/yt-dlp-version
RUN python3 -m venv /opt/yt \
 && /opt/yt/bin/pip install --no-cache-dir --pre "yt-dlp[default]" \
 && ln -sf /opt/yt/bin/yt-dlp /usr/local/bin/yt-dlp \
 && yt-dlp --version

ADD https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/download/2.0.0/bgutil-ytdlp-pot-provider.zip /etc/yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip
RUN chmod 644 /etc/yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip

# WARP של Cloudflare (15.12.2026): מ-13.12 יוטיוב חוסמת שירים מה-IP של Render.
# wgcf רושם חיבור WARP חינמי, ו-wireproxy מריץ את מנהרת ה-WireGuard בלי הרשאות
# root ופותח SOCKS5 מקומי שרק yt-dlp משתמש בו. שני קבצים בינאריים, בלי התקנה.
ADD https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_amd64 /opt/warp/wgcf
ADD https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_amd64.tar.gz /tmp/wireproxy.tgz
RUN chmod 755 /opt/warp/wgcf \
 && mkdir -p /tmp/wp && tar xzf /tmp/wireproxy.tgz -C /tmp/wp \
 && cp "$(find /tmp/wp -type f -name wireproxy | head -1)" /opt/warp/wireproxy \
 && chmod 755 /opt/warp/wireproxy \
 && rm -rf /tmp/wp /tmp/wireproxy.tgz \
 && /opt/warp/wgcf --help > /dev/null && test -x /opt/warp/wireproxy
# usque: אותו WARP, אבל על HTTP/2 (TCP לפורט 443). ב-Render ה-WireGuard (UDP)
# לא מקבל תשובה, אז זה המנוע שבשימוש (WARP_ENGINE, ברירת מחדל usque).
ADD https://github.com/Diniboy1123/usque/releases/download/v5.0.0/usque_5.0.0_linux_amd64.zip /tmp/usque.zip
RUN mkdir -p /tmp/usq && unzip -o -q /tmp/usque.zip -d /tmp/usq \
 && cp "$(find /tmp/usq -type f -name usque | head -1)" /opt/warp/usque \
 && chmod 755 /opt/warp/usque \
 && rm -rf /tmp/usq /tmp/usque.zip \
 && /opt/warp/usque --help > /dev/null

COPY --from=pot /app /opt/bgutil
RUN test -f /opt/bgutil/build/main.js

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

COPY server.js ytworker.py ./
COPY start.sh ./
RUN chmod 755 start.sh

# נתיבים מוחלטים, כדי ש-spawn לא יהיה תלוי ב-PATH של זמן הריצה
ENV NODE_ENV=production \
    FFMPEG_PATH=/usr/local/bin/ffmpeg \
    YTDLP_PATH=/opt/yt/bin/yt-dlp \
    YT_PYTHON=/opt/yt/bin/python3 \
    POT_BASE_URL=http://127.0.0.1:4416 \
    PORT=3000 \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

EXPOSE 3000
CMD ["./start.sh"]
