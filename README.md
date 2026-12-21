# Strassenjagd: Live-Version

Vier Läufer laufen durch ein Spielgebiet (mitgeliefert: Basel und Reigoldswil). Wer einen Strassenabschnitt (etwa 40 m) zuerst läuft, besitzt ihn. Die Live-Karte zeigt Besitz, Positionen und die Meter pro Läufer.

Die Strassennetze stammen aus deinen OpenStreetMap-Exporten und liegen im Ordner `areas/`:

| Gebiet | Datei | Strassen | Abschnitte |
|---|---|---|---|
| Basel (Standard) | `areas/basel.json` | 308,5 km | 8'436 |
| Reigoldswil | `areas/reigoldswil.json` | 34,7 km | rund 870 |

Das Gebiet wählst du mit der Umgebungsvariable `NETWORK_FILE`, zum Beispiel `NETWORK_FILE=areas/reigoldswil.json npm start`. Jedes Gebiet hat einen eigenen Spielstand und eigene Tokens (`data/state-<gebiet>.json`).

## Was im Ordner liegt

| Datei | Zweck |
|---|---|
| `server.js` | Nimmt GPS-Positionen an, ordnet sie Abschnitten zu, vergibt den Besitz, schickt den Stand per WebSocket an die Karte |
| `public/index.html` | Live-Karte mit Zählertafel |
| `public/run.html` | Läufer-Seite für den Browser (ohne App) |
| `public/admin.html` | Spiel starten, beenden, zurücksetzen, Namen ändern, Zugangslinks |
| `public/net.js` | Zerlegt das Netz in Abschnitte (Server und Karte nutzen dieselbe Datei) |
| `areas/*.json` | Strassennetze der Spielgebiete |
| `build_network.py` | Baut aus einem Overpass-Export (GeoJSON) ein neues Spielgebiet |
| `test.js` | Simuliert GPS-Läufe und prüft die Zuordnung (`npm test`) |
| `Dockerfile` | Zum Veröffentlichen |

## 1. Lokal ausprobieren

Du brauchst Node.js ab Version 18.

```
npm install
npm start
```

Der Server schreibt beim Start die Adresse der Verwaltung und die vier Tokens ins Terminal. Öffne `http://localhost:3000/admin?key=...` und drücke «Spiel starten». Die Karte liegt unter `http://localhost:3000/`.

Mit `npm test` (Basel) oder `npm run test:reigoldswil` läuft eine Simulation mit verrauschten GPS-Daten. Sie prüft Zuordnung, Reihenfolge, Tempolimit und nachgesendete Positionen.

## 2. Im Internet veröffentlichen

Die Handys müssen den Server über HTTPS erreichen. Der Ordner enthält ein `Dockerfile`. Das funktioniert bei Render, Fly.io, Railway und ähnlichen Anbietern:

1. Ordner in ein Git-Repository legen und beim Anbieter als «Web Service» aus dem Dockerfile bauen lassen.
2. Umgebungsvariable `ADMIN_KEY` setzen (ein langes Zufallspasswort). Ohne sie wird bei jedem frischen Start ein neuer Schlüssel erzeugt und ins Log geschrieben.
3. Einen **dauerhaften Speicher** (Disk/Volume) auf `/data` einbinden. Ohne ihn geht der Spielstand bei jedem Neustart oder Update verloren.
4. Der Server läuft als **eine** Instanz. Nicht horizontal skalieren, sonst teilen sich die Instanzen den Spielstand nicht.

Danach: `https://deine-adresse/admin?key=DEIN_ADMIN_KEY`.

## 3. Handys einrichten

Auf der Verwaltungsseite steht für jeden Läufer ein eigener Token. Mit diesem Token meldet sich das Handy an.

**Empfohlen: Traccar Client** (kostenlose App für iPhone und Android, läuft auch bei gesperrtem Bildschirm)

- Geräte-Kennung: der Token des Läufers
- Server-URL: `https://deine-adresse/osmand`
- Intervall: 5 Sekunden, Genauigkeit: hoch
- Dienst starten und dem Standortzugriff «immer» zustimmen

**Alternative: OwnTracks** im HTTP-Modus mit der URL `https://deine-adresse/owntracks?token=TOKEN`.

**Ohne App:** Läufer öffnen `https://deine-adresse/run?token=TOKEN` im Browser und tippen «Tracking starten». Bildschirm anlassen und die Seite im Vordergrund lassen. Auf iPhones hält Safari die Seite im Hintergrund oft an. Dann fehlen Positionen.

Hinweis: Ich habe die Schnittstellen mit simulierten Anfragen im Format dieser Apps getestet, nicht mit den echten Apps. Mach vor dem ersten Spiel einen kurzen Probelauf zu zweit.

## 4. Spieldauer

Ein Spiel dauert standardmässig **60 Minuten** und endet von selbst. Auf der Verwaltungsseite kannst du vor dem Start die Dauer in Minuten ändern. Die Karte zeigt die Spielzeit als «von 1:00:00».

Positionen, die ein Handy erst nach dem Ende nachsendet (zum Beispiel nach kurzem Funkloch), zählen noch bis 10 Minuten nach dem Ende, wenn sie vor dem Ende aufgezeichnet wurden. Dadurch kann sich das Endergebnis in dieser Zeit noch leicht ändern. Wer also genau auswerten will, wartet etwa 10 Minuten.

## 5. So werden Positionen zugeordnet

- Positionen mit schlechterer Genauigkeit als 30 m werden verworfen.
- Läufst du zwischen zwei Positionen schneller als 25 km/h, zählt dieses Stück nicht (kein Rad, kein Auto).
- Jede Position und der Weg dazwischen werden auf die nächste Strasse im Umkreis von 15 m gelegt. Parallele Strassen in der Nähe werden nicht mitgezählt.
- Jeder Abschnitt ist in vier Teilstücke geteilt. Er gehört dir, sobald du drei davon berührt hast. So zählt eine Querstrasse nicht, an der du nur vorbeirennst.
- Der frühere Zeitstempel gewinnt. Kommen Positionen verspätet an (zum Beispiel weil das Handy kurz offline war), kann ein Abschnitt noch den Besitzer wechseln, wenn der andere nachweislich früher dort war.
- Tunnel, private Wege und Hofzufahrten (`service=driveway`) sind nicht im Netz.
- Kleine, vom Hauptnetz abgetrennte Stücke (zum Beispiel einzelne Wege am Rand des Ausschnitts) fehlen ebenfalls.

Einstellungen per Umgebungsvariable: `GAME_MINUTES` (60), `NETWORK_FILE` (areas/basel.json), `MAX_KMH` (25), `MAX_ACCURACY` (30), `SNAP_M` (15), `DELAY_S` (30), `PORT` (3000), `DATA_DIR`.

## 6. Datenschutz

- Alle vier müssen dem Teilen ihres Standorts zustimmen.
- Die Karte zeigt Positionen und Besitz mit `DELAY_S` Sekunden Verzögerung (Standard 30). Das schützt die Läufer und verhindert, dass jemand dem Führenden direkt hinterherläuft.
- Wer den Link zur Karte kennt, sieht den Spielstand. Gib ihn nur Leuten, die das sehen dürfen.
- Auf dem Server liegen nur Besitz und Zeitstempel der Abschnitte. Einzelne GPS-Spuren werden nicht gespeichert.

## 7. Teststand

Die Simulation (1,6 km Route, 5 m GPS-Rauschen, Position alle 5 s) ergab: 95 % der Abschnitte auf der Route wurden zugeordnet, 98 % der zugeordneten Abschnitte lagen auf der Route. Echte Läufe in engen Gassen oder zwischen hohen Häusern können schlechter abschneiden. Dann hilft ein grösserer `SNAP_M`-Wert oder eine kürzere Abschnittsgrösse. Probiert es mit einem echten Lauf aus.

## 8. Neues Spielgebiet hinzufügen

1. In overpass turbo die Strassen als Linien abfragen (`way["highway"]`), ausführen und als GeoJSON exportieren.
2. Netz bauen (Python 3). Als Ursprung gibst du Breite und Länge der Ortsmitte an:
   `python3 build_network.py export.geojson areas/meinort.json 47.3978 7.6920 "Mein Ort"`
3. Server mit `NETWORK_FILE=areas/meinort.json` starten.

Der Test mit `NETWORK_FILE=areas/meinort.json npm test` prüft, ob die Zuordnung im neuen Gebiet funktioniert.
