# Budget Manager

Eine progressive Web-App zur persönlichen Haushaltsverwaltung. Daten werden lokal im Browser gespeichert und können optional über RxForge geräteübergreifend synchronisiert werden.

## Features

- **Dashboard** – Monatsübersicht mit Budget-Fortschrittsbalken, Schnellstatistiken und Ausgaben nach Kategorie
- **Kategorien** – frei konfigurierbare Budgetkategorien mit Emoji-Icon, Farbe und prozentualer Budgetzuteilung
- **Ausgaben** – Ausgaben erfassen mit Betrag, Kategorie, Zahlungsquelle, Beschreibung und Datum
- **Monatswechsel** – Navigation zwischen Monaten per Pfeil-Buttons in der Navbar
- **Themes** – 8 DaisyUI-Themes wählbar (Light, Dark, Cupcake, Corporate, Synthwave, Cyberpunk, Forest, Luxury)
- **RxForge Sync** – optionale bidirektionale Echtzeit-Synchronisation über OAuth 2.0

## Tech Stack

| Schicht | Technologie |
|---|---|
| UI-Framework | Vue 3 (ESM, kein Build-Step) |
| Styling | Tailwind CSS + DaisyUI 4 |
| Lokale Datenbank | RxDB 15 + Dexie (IndexedDB) |
| Sync | RxDB Replication Protocol + Server-Sent Events |
| Auth | OAuth 2.0 Authorization Code Flow (RxForge) |

Das Projekt benötigt keinen Build-Schritt – alle Abhängigkeiten werden per CDN/ESM-Import geladen.

## Projektstruktur

```
budget/
├── index.html        # App-Shell mit Importmap
├── css/
│   └── app.css       # Globale Styles (Animationen, FAB, Navbar)
└── js/
    ├── app.js        # Vue-App, Komponenten, State-Management
    ├── db.js         # RxDB-Datenbankschemas und Hilfsfunktionen
    └── sync.js       # RxForge OAuth-Flow und Replikationslogik
```

## Lokale Entwicklung

### Mit Docksal

```bash
fin init
```

Der Docroot zeigt direkt auf das Projektverzeichnis (`.`).

### Ohne Docksal

Einen einfachen HTTP-Server starten (ES-Module funktionieren nicht via `file://`):

```bash
# Python
python3 -m http.server 8080

# Node.js
npx serve .
```

Dann im Browser `http://localhost:8080` aufrufen.

## Datenspeicherung

Alle Daten werden in der **IndexedDB** des Browsers gespeichert (Datenbankname: `budgetmanager_v1`). Es gibt drei Collections:

- `settings` – monatliches Gesamtbudget, Theme
- `categories` – Budgetkategorien mit Prozentsatz
- `expenses` – einzelne Ausgaben, indexiert nach Monat

## RxForge Sync (optional)

Die Synchronisation nutzt RxForge als Backend:

1. In den **Einstellungen** → „Mit RxForge verbinden" klicken
2. OAuth-Autorisierung im Browser abschließen
3. Sync startet automatisch – Änderungen werden in Echtzeit über SSE übertragen

Konfliktauflösung: Last-Write-Wins über `updatedAt`-Timestamp.

Zum Trennen: Einstellungen → „Trennen" (widerruft das Token serverseitig).

## Standard-Kategorien

Beim ersten Start können die 10 vordefinierten Kategorien geladen werden:

| Kategorie | Budget-Anteil |
|---|---|
| Wohnen / Miete | 30 % |
| Lebensmittel | 15 % |
| Transport | 10 % |
| Nebenkosten | 8 % |
| Entertainment | 8 % |
| Gesundheit | 7 % |
| Essen gehen | 7 % |
| Kleidung | 5 % |
| Telekommunikation | 5 % |
| Sonstiges | 5 % |
