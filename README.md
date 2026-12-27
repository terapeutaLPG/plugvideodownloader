# GrabIt

Rozszerzenie Chrome (Manifest V3), które wykrywa i pobiera strumienie wideo (HLS, DASH, MP4/WebM) z dowolnej strony. Ma osobny ekstraktor dla **cda.pl**.

- Nie ma limitów czasu, rozdzielczości ani liczby segmentów.
- Jakość się nie zmienia. Strumienie są tylko kopiowane i przepakowywane (`-c copy` / własny muxer fMP4). Nic nie jest kodowane od nowa.
- Długie materiały nie zapychają pamięci. Segmenty trafiają do OPFS (prywatny system plików przeglądarki), nie do RAM.
- Odszyfrowuje HLS AES-128 przez WebCrypto (klucz z `URI`, IV z playlisty albo z numeru sekwencji).
- Kolejka ma pauzę i wznawianie, ponowienia z wykładniczym backoffem i pobieranie kawałkami przez `Range`. Po błędzie 403 lub 410 odświeża token.

---

## Instalacja

1. Zainstaluj zależności. Ten krok kopiuje ffmpeg.wasm lokalnie do `vendor/ffmpeg` (MV3 zabrania ładowania kodu z CDN):
   ```bash
   npm install
   ```
   Jeśli katalog `vendor/ffmpeg/` już istnieje, możesz pominąć ten krok.
2. Otwórz w Chrome adres `chrome://extensions`.
3. Włącz **Tryb dewelopera** (przełącznik w prawym górnym rogu).
4. Kliknij **Załaduj rozpakowane** i wskaż katalog z plikiem `manifest.json`.
5. Przypnij ikonę GrabIt do paska narzędzi.

Potrzebny jest Chrome 116 lub nowszy.

Opcjonalnie:
- `npm run icons` generuje ikony od nowa.
- `npm test` uruchamia testy parserów.

## Użycie

1. Otwórz stronę z wideo i uruchom odtwarzanie. Na cda.pl dane pojawią się od razu, bez odtwarzania.
2. W prawym dolnym rogu pojawi się pomarańczowy przycisk z licznikiem. Licznik widać też na ikonie rozszerzenia.
3. W panelu wybierz jakość, ścieżkę audio i napisy. Potem kliknij **Pobierz**, **Pobierz zaznaczone** albo **Pobierz wszystko**.
4. Postęp widać w panelu i w popupie (zakładka *Kolejka*). Tam też możesz wstrzymać, wznowić, anulować lub ponowić zadanie.
5. Pliki trafiają do folderu `Pobrane/GrabIt/<domena>/<szablon nazwy>.mp4`. Obok zapisuje się plik `.json` z metadanymi.

Szablon nazwy ustawisz w popupie (*Ustawienia*). Dostępne tokeny: `{title}`, `{quality}`, `{date}`, `{time}`, `{host}`, `{id}`.

---

## Architektura

```
manifest.json
src/
  injected.js            MAIN world: hooki fetch/XHR/MSE/HTMLMediaElement.src/performance, nasłuch SPA
  content.js             ISOLATED world: deduplikacja, filtr reklam i podglądów, metadane, panel
  service_worker.js      rejestr strumieni, kolejka, DNR, odświeżanie tokenów, downloads, badge, log
  lib/
    hls.js               parser M3U8: master/media, MAP, BYTERANGE, KEY, DISCONTINUITY, audio, napisy
    dash.js              parser MPD (własny parser XML, bo SW nie ma DOMParser)
    dnr.js               reguły declarativeNetRequest: Referer/Origin dla żądań rozszerzenia
    classify.js          klasyfikacja URL-i i filtr reklam (dla SW)
    settings.js          ustawienia
    util.js              URL-e z tokenami, nazwy plików, backoff, log
  extractors/
    index.js             rejestr: hostname -> moduł
    cda.js               cda.pl: player_data, odszyfrowanie URL-a, API videoGetLink, jakości, manifesty
    generic.js           Vimeo (config playera), YouTube, Twitter/X
    universal.js         fallback dla dowolnego manifestu i bezpośredniego pliku
  offscreen/
    offscreen.html/.js   wykonawca zadań (żyje niezależnie od usypiania SW)
    downloader.js        pula segmentów, retry, Range, AES-128, refresh tokenu, składanie
    fmp4mux.js           strumieniowy muxer fMP4 (wideo + audio -> MP4) prosto do OPFS
    remux.js             ffmpeg.wasm (-c copy) dla TS/ADTS -> MP4
    opfs.js              OPFS: segmenty na dysku zamiast w RAM
  ui/panel.js            panel w Shadow DOM
  popup/                 kolejka, strumienie karty, ustawienia, log
  options/               wykluczone domeny, tryb cichy
vendor/ffmpeg/           lokalna kopia @ffmpeg/ffmpeg 0.12.10 + @ffmpeg/core 0.12.6
scripts/                 vendor-ffmpeg.mjs, make-icons.mjs
tests/                   testy parserów (node --test)
```

### Jak powstaje plik wynikowy

| Źródło | Ścieżka składania | Pamięć |
|---|---|---|
| Bezpośredni MP4/WebM | kawałki po 8 MB przez `Range`, potem sklejenie | stała |
| DASH / HLS-fMP4 (CMAF) | **własny muxer fMP4**: wspólny `moov`, przeplot `moof+mdat` po `tfdt` | stała |
| HLS TS (+ osobne audio) | ffmpeg.wasm `-c copy` → MP4 (wejścia przez WORKERFS, czytane leniwie z OPFS) | rozmiar wyniku |
| TS powyżej limitu remuksu lub błąd ffmpeg | surowe `.ts`/`.aac` + lokalne `.m3u8` (EXT-X-BYTERANGE) + `.mux.txt` z gotowym poleceniem ffmpeg | stała |

Plik `.m3u8` z trybu surowego wskazuje zakresy bajtów w sklejonym pliku. Otworzysz go od razu w VLC, mpv albo ffplay. Do MP4 złożysz go poleceniem z pliku `.mux.txt`, bez utraty jakości.

---

## Znane ograniczenia

- **DRM: Widevine, PlayReady, FairPlay, SAMPLE-AES.** Takie strumienie są wykrywane po `ContentProtection` (DASH) oraz `KEYFORMAT`/`METHOD` (HLS) i oznaczane w panelu czerwonym tagiem `DRM`. Pobieranie jest dla nich wyłączone. Klucze do nich wydaje serwer licencji wyłącznie modułowi CDM przeglądarki i nie trafiają do JavaScriptu, więc rozszerzenie ich nie odszyfruje. Reszta funkcji działa normalnie, także na tej samej stronie.
- **YouTube** używa protokołu SABR/UMP z podpisanymi, krótkotrwałymi URL-ami, a nie zwykłych manifestów. Przechwycenie zadziała tylko tam, gdzie YouTube wystawia klasyczny HLS (np. część transmisji na żywo).
- **cda.pl premium.** Ekstraktor czyta dane playera z karty, więc korzysta z Twojej sesji. Materiały premium są dostępne, jeśli Twoje konto ma do nich dostęp i jesteś zalogowany w tej przeglądarce.
- **Remux ffmpeg.wasm** trzyma plik wyjściowy w pamięci. Dlatego dla strumieni TS powyżej limitu z ustawień (domyślnie 1800 MB) zapisywane są surowe strumienie z `.m3u8` i poleceniem złożenia. DASH i fMP4 tego limitu nie mają, bo składa je własny muxer.
- **Playlisty HLS bez `EXT-X-ENDLIST`** (live/EVENT) są nagrywane w pętli w czasie rzeczywistym, aż pojawi się `ENDLIST`, playlista przestanie rosnąć, minie limit czasu albo klikniesz **Zakończ i zapisz** w popupie. Segmentów, które wypadły z okna przed startem, nie da się odzyskać. DASH live: tylko segmenty dostępne w chwili startu.
- **Zmiana `EXT-X-MAP` w połowie playlisty** (inny init po `DISCONTINUITY`) i **wielookresowy DASH z różnymi initami**: używany jest pierwszy init. Wtrącone reklamy o innych parametrach kodeka mogą zepsuć fragment pliku.
- Strony, które pobierają media przez WebSocket lub WebRTC albo składają je w Workerze bez fetch/XHR, mogą umknąć hookom. Część z nich i tak wyłapie `webRequest`.
- `chrome.downloads` zapisuje tylko w katalogu Pobrane (z podfolderami).

---

## Własny ekstraktor w 10 linijkach

Utwórz plik `src/extractors/mojserwis.js`:

```js
import { buildFromDetection } from './universal.js';
export default {
  id: 'mojserwis', hosts: ['mojserwis.pl'],
  matches: (url) => /\/film\/\d+/.test(url),
  async extract(ctx) {
    const html = await ctx.fetchText(ctx.pageUrl, { referer: ctx.pageUrl });
    const m = /"hls":"([^"]+\.m3u8[^"]*)"/.exec(html);
    const s = m && await buildFromDetection({ kind: 'hls', url: m[1].replace(/\\\//g, '/'), frameUrl: ctx.pageUrl }, ctx);
    return { streams: s ? [{ ...s, title: ctx.pageTitle, source: 'extractor:mojserwis' }] : [], notes: [] };
  }
};
```

Potem w `src/extractors/index.js` dopisz `import mojserwis from './mojserwis.js';` i dodaj `mojserwis` do tablicy `MODULES`. Przeładuj rozszerzenie.

Obiekt `ctx` udostępnia:
- `fetchText(url, {referer, credentials})` i `fetchJson(...)`: żądania z ustawionym Refererem,
- `probe(url, {referer})`: rozmiar pliku i informacja, czy serwer obsługuje Range,
- `execInFrame(fn)`: wykonuje funkcję w świecie MAIN ramki,
- `pageUrl`, `pageTitle`, `tabId`, `log`, `settings`.

Opcjonalna metoda `refresh(job, ctx)` zwraca `{url}` ze świeżym tokenem. Kolejka wywołuje ją po błędzie 403 lub 410.

---

## Troubleshooting

| Problem | Co zrobić |
|---|---|
| Brak przycisku i licznika | Odtwórz kilka sekund wideo. Kliknij ⟳ w panelu. Sprawdź, czy domena nie jest na liście wykluczeń i czy nie włączyłeś trybu cichego. Po instalacji przeładuj otwarte karty. |
| Licznik pokazuje 0, a wideo gra | W popupie (*Ta karta*) może być komunikat o MediaSource: strona używa MSE, a manifest nie przeszedł przez fetch/XHR. Przeładuj stronę z otwartym popupem lub panelem. Zajrzyj do zakładki *Log*. |
| `HTTP 403` / „odświeżanie tokenu nie pomogło” | Token wygasł, a strona nie wydała nowego. Otwórz stronę ponownie, zaloguj się, jeśli trzeba, i kliknij **Ponów**. Pobrane segmenty zostają w OPFS. |
| Zadanie zatrzymało się po restarcie przeglądarki | Ma status *wstrzymane*. Kliknij **Wznów**. Pobieranie ruszy od miejsca przerwania. |
| Zamiast MP4 dostałem `.ts` + `.m3u8` + `.mux.txt` | Strumień przekroczył limit remuksu albo ffmpeg zgłosił błąd (szczegóły w `.json` i w logu). Złóż plik poleceniem z `.mux.txt` albo podnieś limit w ustawieniach. |
| „ffmpeg.wasm niedostępny” | Brakuje katalogu `vendor/ffmpeg`. Uruchom `npm install` (lub `npm run vendor`) i przeładuj rozszerzenie. |
| Tag `DRM` przy strumieniu | Zobacz *Znane ograniczenia*. Tego strumienia nie da się odszyfrować. |
| Dużo zajętego miejsca | Popup → *Wyczyść zakończone* usuwa też osierocone katalogi OPFS. Zajętość sprawdzisz w `chrome://settings/content/all` dla tego rozszerzenia. |
| Logi techniczne | `chrome://extensions` → GrabIt → *service worker* (konsola SW). Dokument offscreen sprawdzisz w `chrome://inspect/#other`. |
