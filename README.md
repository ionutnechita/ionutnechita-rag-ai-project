# RAG AI Agent

Un agent AI bazat pe tehnologia RAG (Retrieval-Augmented Generation) care permite interacțiunea cu documente în limba română. Acest proiect utilizează modele de inteligență artificială pentru a procesa și răspunde la întrebări bazate pe documentele încărcate.

## 🌟 Caracteristici principale

- ✅ Încărcare și procesare documente (PDF, XML, text)
- ✅ Căutare semantică în documente
- ✅ Chat interactiv bazat pe conținutul documentelor
- ✅ Suport pentru mai multe sesiuni de chat
- ✅ Interfață utilizator modernă și intuitivă
- ✅ Răspunsuri generate cu Google Gemini, embeddings create local cu Ollama

## 🚀 Cerințe de sistem

- Node.js 22.12 sau mai nou (22 LTS sau 24) și npm
- [Ollama](https://ollama.com/) cu modelul de embedding `nomic-embed-text` — necesar pentru indexarea documentelor și pentru căutare
- O cheie API [Google Gemini](https://aistudio.google.com/apikey) — necesară pentru generarea răspunsurilor (`gemini-2.5-flash`)

Nu este nevoie de un server de baze de date: aplicația folosește un fișier SQLite (`data/rag.db`) pe care îl creează singură la prima pornire.

## ⚙️ Instalare

1. **Clonează repository-ul**
   ```bash
   git clone https://github.com/ionutnechita/ionutnechita-rag-ai-project.git
   cd ionutnechita-rag-ai-project
   ```

2. **Instalează dependințele**
   ```bash
   npm ci
   ```
   Nu este nevoie de `--legacy-peer-deps`. Pachetul `better-sqlite3` descarcă un binar precompilat; dacă nu există unul pentru platforma ta, este compilat local (necesită Python și un compilator C++).

3. **Pregătește Ollama**
   ```bash
   ollama pull nomic-embed-text
   ollama serve        # dacă nu rulează deja ca serviciu
   ```

4. **Configurează variabilele de mediu**
   ```bash
   cp .env.example .env.local
   ```
   apoi completează valorile în `.env.local`:

   | Variabilă | Obligatorie | Implicit | Rol |
   | --- | --- | --- | --- |
   | `GOOGLE_GENERATIVE_AI_API_KEY` | da, pentru chat | – | Cheia API Gemini folosită la generarea răspunsurilor |
   | `OLLAMA_BASE_URL` | nu | `http://localhost:11434` | Adresa serverului Ollama |
   | `OLLAMA_EMBEDDING_MODEL` | nu | `nomic-embed-text` | Modelul de embedding din Ollama |
   | `MAX_UPLOAD_MB` | nu | `10` | Dimensiunea maximă a unui fișier încărcat, în MB |
   | `PDF_MAX_PAGES` | nu | `1000` | Numărul maxim de pagini al unui PDF; cele mai lungi sunt respinse |
   | `PDF_TIMEOUT_SECONDS` | nu | `60` | Timpul maxim, în secunde, pentru extragerea textului dintr-un PDF; la depășire, PDF-ul este respins |
   | `PDF_MAX_CONCURRENT` | nu | `2` | Câte PDF-uri sunt analizate în același timp; celelalte încărcări așteaptă la rând, nu eșuează |
   | `PDF_WORKER_MEMORY_MB` | nu | `512` | Memoria maximă (heap), în MB, pentru analiza unui PDF; la depășire, PDF-ul este respins |
   | `RAG_DB_PATH` | nu | `data/rag.db` | Calea fișierului SQLite |
   | `RAG_UPLOAD_DIR` | nu | `uploads` | Directorul în care sunt păstrate fișierele încărcate |

   Fișierele `.env*` sunt ignorate de git; nu pune niciodată cheia API în repository.

### Gemini și Ollama: cine ce face

Aplicația folosește ambele servicii, fiecare pentru altceva:

- **Ollama** (local) transformă fragmentele de document și întrebările în vectori (embeddings). Fără Ollama, documentele încărcate rămân cu starea „failed", iar chatul răspunde fără context din documente.
- **Gemini** (cloud) scrie răspunsul pe baza fragmentelor găsite. Fără cheie API, chatul răspunde cu o eroare explicită (HTTP 503).

Dacă schimbi modelul de embedding, documentele deja încărcate trebuie șterse și încărcate din nou: vectorii creați cu alt model au altă dimensiune și sunt ignorați la căutare.

## 🚦 Pornirea aplicației

**Dezvoltare**
```bash
npm run dev
```

**Producție**
```bash
npm run build
npm start
```

Apoi deschide [http://localhost:3000](http://localhost:3000) în browser. Panoul din stânga arată starea conexiunii cu Gemini și cu Ollama.

Datele aplicației (baza de date și fișierele încărcate) stau în `data/` și `uploads/` și nu sunt urmărite de git. Pentru a porni de la zero, oprește aplicația și șterge `data/rag.db` și conținutul directorului `uploads/`.

## ✅ Verificări

```bash
npm run lint        # ESLint
npm run typecheck   # verificarea tipurilor TypeScript
npm test            # teste unitare și de rute (Vitest)
```

Testele nu au nevoie de Ollama sau de o cheie Gemini: modelele sunt înlocuite cu simulări, iar baza de date și fișierele încărcate sunt create într-un director temporar. O parte din testele rutei de chat (`tests/chat-route-google.test.ts`) rulează pachetul real al furnizorului Google și înlocuiesc doar rețeaua de sub el, cu răspunsuri scrise de mână în formatul API-ului Gemini; nicio cerere nu pleacă de pe mașină. Răspunsurile reale ale Gemini nu au fost încă verificate din acest depozit.

## 🛠 Utilizare

1. **Încarcă documente**
   - Apasă pe butonul "Upload Document"
   - Selectează unul sau mai multe fișiere PDF, XML sau TXT (cel mult 10 MB fiecare și 20 de fișiere odată)
   - Așteaptă până când documentele sunt procesate; PDF-urile scanate, fără text, sunt respinse, la fel și cele cu peste 1000 de pagini sau care nu pot fi citite în 60 de secunde (limite configurabile)

2. **Pune întrebări**
   - Scrie întrebarea ta în câmpul de chat
   - Apasă Enter sau butonul de trimitere
   - AI-ul va răspunde pe baza conținutului documentelor încărcate
   - Un răspuns pe care modelul l-a încheiat înainte de vreme (limită de lungime, filtru de conținut, flux întrerupt) primește o notă sub el

3. **Gestionează sesiunile**
   - Poți crea noi sesiuni de chat
   - Poți reveni la conversații anterioare
   - Poți șterge documentele încărcate când nu mai sunt necesare

## 🛠 Tehnologii utilizate

- **Frontend**: Next.js 16 (App Router), React 19, TypeScript
- **UI**: Radix UI, Tailwind CSS 3, shadcn/ui
- **Backend**: Next.js Route Handlers
- **Bază de date**: SQLite prin better-sqlite3
- **AI**: Google Gemini (răspunsuri, prin Vercel AI SDK) și Ollama (embeddings)
- **Procesare documente**: pdf.js-extract, xml2js
- **Calitate**: ESLint, Vitest, GitHub Actions

## 📂 Structura proiectului

```
.
├── app/                       # Interfața și rutele API (app/api)
├── components/                # Componentele React
├── lib/                       # Logica de bază
│   ├── database.ts            # Schema și accesul la baza de date SQLite
│   ├── document-processor.ts  # Extragerea textului din PDF, XML și text
│   ├── chunking.ts            # Împărțirea textului în fragmente
│   ├── similarity.ts          # Similaritatea cosinus și ordonarea rezultatelor
│   ├── upload.ts              # Validarea fișierelor încărcate
│   ├── chat-request.ts        # Validarea cererilor de chat
│   ├── data-stream.ts         # Interpretarea fluxului în care sosește răspunsul
│   ├── answer-stream.ts       # Citirea unui răspuns până la capăt, pentru pagină
│   └── ollama-client.ts       # Clientul pentru Ollama
├── scripts/init-database.sql  # Schema bazei de date, ca referință
├── tests/                     # Teste Vitest
├── data/                      # Baza de date SQLite (creată la rulare)
├── uploads/                   # Fișierele încărcate (create la rulare)
└── public/                    # Fișiere statice
```

## 🤝 Contribuții

Contribuțiile sunt binevenite! Dacă dorești să contribui, te rog să creezi un Pull Request.

## 📄 Licență

Acest proiect este licențiat sub [MIT License](LICENSE).

## ✨ Recunoștințe

- [Next.js](https://nextjs.org/)
- [Ollama](https://ollama.com/)
- [Google Gemini](https://ai.google.dev/)
- [Shadcn/ui](https://ui.shadcn.com/)

---

<div align="center">
  <p>Realizat cu ❤️ pentru comunitatea de AI din România</p>
</div>
