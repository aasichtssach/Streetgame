# Strassenjagd: Live-Version

Mehrere Läufer (1 bis 12, Standard 4, im Admin einstellbar) laufen durch ein Spielgebiet (mitgeliefert: Basel, Reigoldswil und Muttenz). Wer einen Strassenabschnitt (etwa 20 m) zuerst läuft, besitzt ihn. Die Live-Karte zeigt Besitz, Positionen und die Meter pro Läufer.

Die Strassennetze stammen aus deinen OpenStreetMap-Exporten und liegen im Ordner `areas/`:

| Gebiet | Datei | Strassen | Abschnitte |
|---|---|---|---|
| Basel (Standard) | `areas/basel.json` | 308,5 km | 15'734 |
| Reigoldswil | `areas/reigoldswil.json` | 34,7 km | 1'772 |
| Muttenz | `areas/muttenz.json` | 30,9 km | 1'552 |
| Muttenz Test | `areas/muttenz-test.json` | 12,3 km | 617 |

«Muttenz Test» ist ein Ausschnitt aus der Muttenz-Karte zum Ausprobieren: der Block zwischen Tramstrasse, Hauptstrasse, Pfaffenmattweg/Baselstrasse, Grendelweg und Margelackerstrasse.

Der Server lädt beim Start **alle** Dateien aus `areas/` gleichzeitig. Jedes Gebiet hat einen eigenen Spielstand (`data/state-<gebiet>.json`), eigene Läufer und eigene Tokens, und alle können parallel laufen. Welche Karte die Hauptseite zeigt, bestimmt nur die Verwaltung: Im Admin wählst du unter «Spielgebiet» eine Karte und klickst «Diese Karte auf der Hauptseite zeigen». Offene Hauptseiten laden dann von selbst neu. Die Wahl wird in `data/aktiv.json` gespeichert. Ohne Schlüssel sieht niemand die anderen Karten. Mit `/?area=muttenz&key=SCHLÜSSEL` siehst du eine andere Karte als Vorschau. Der Schlüssel ist für alle Gebiete derselbe.
Ein Token gehört zu genau einem Gebiet. Die Handy-App braucht deshalb keine Gebietsangabe. `NETWORK_FILE` bestimmt nur noch das Standardgebiet, das ohne `?area=` angezeigt wird. Mit `AREAS=basel,muttenz` lädst du nur bestimmte Gebiete (spart Speicher).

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

Mit `npm test` (Basel), `npm run test:reigoldswil` oder `NETWORK_FILE=areas/muttenz.json node test.js` läuft eine Simulation mit verrauschten GPS-Daten. Sie prüft Zuordnung, Reihenfolge, Tempolimit und nachgesendete Positionen.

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

- **Device identifier:** der Token des Läufers (steht auf der Verwaltungsseite)
- **Server URL:** `https://deine-adresse/osmand`, ohne Port (nicht 5055)
- **Location accuracy:** Highest
- **Interval:** 5 Sekunden, **Distance:** 0 (die Zeit-Einstellung gilt in der Android-App nur, wenn Distance auf 0 steht oder die Genauigkeit auf Highest)
- **Offline buffering:** an (sendet Positionen nach, wenn kurz kein Netz da ist)
- **Continuous tracking:** an. Sonst pausiert die App die Updates, sobald sie dich als stehend erkennt (Meldung «StationaryEnter: pausing»), zum Beispiel am Start.
- Android: App von der Akkuoptimierung ausnehmen, genauen Standort, Hintergrundstandort und körperliche Aktivität erlauben. iPhone: Standortzugriff «Immer», Hintergrundaktualisierung an, App nicht aus dem App-Umschalter wegwischen.
- Dann den Dienst in der App starten. Unter «Show status» siehst du Upload-Fehler. Auf der Verwaltungsseite zählt die Zeile des Läufers die empfangenen Positionen mit.

Der Server versteht das aktuelle Format der App (POST mit JSON) sowie ältere Formate mit URL-Parametern.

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

Einstellungen per Umgebungsvariable: `GAME_MINUTES` (60), `NETWORK_FILE` (areas/basel.json), `MAX_KMH` (25), `MAX_ACCURACY` (30), `SNAP_M` (15), `DELAY_S` (0, also ohne Verzögerung), `PLAYERS` (4), `PORT` (3000), `DATA_DIR`.

## 6. Datenschutz

- Alle vier müssen dem Teilen ihres Standorts zustimmen.
- Die Karte zeigt Positionen und Besitz ohne Verzögerung (`DELAY_S=0`). Dafür kann ein Läufer dem Führenden live hinterherlaufen. Wer das nicht will, setzt `DELAY_S=30`.
- Die Anzahl der Läufer stellst du im Admin ein (1 bis 12), solange das Spiel noch nicht gestartet ist. Bestehende Tokens bleiben erhalten.
- Für möglichst Live-Positionen in der Traccar-App: Intervall 2 Sekunden, Genauigkeit «Highest».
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

## Anmeldung per QR-Code
In der Verwaltung hat jeder Läufer einen QR-Code. Scannt ihn der Läufer mit der Handy-Kamera, öffnet sich die App «Traccar Client» und trägt Server-URL (`…/osmand`), Geräte-Kennung (Token) und Intervall 2 s ein. Auf der Läufer-Seite gibt es denselben Link zum Antippen. Das Format `org.traccar.client://config?url=…&id=…&interval=…` stammt aus einem Forenbeitrag der Traccar-Entwickler. Genauigkeit «Highest» und «Offline-Pufferung» stellst du in der App von Hand ein. Das Verhalten der Kamera-Apps ist je nach Handy verschieden.

## Strassennamen
Alle benannten Strassen sind in der Karte beschriftet, gedreht entlang der Strasse. Ein Name erscheint, sobald er in den Abschnitt passt und nichts anderes überdeckt; beim Hineinzoomen kommen mehr dazu. Der Knopf «Aa» schaltet die Namen aus und an. Die Daten stehen im Feld `streets` der Gebietsdatei (`build_network.py` erzeugt es). Strassen ohne Namen in OpenStreetMap bleiben unbeschriftet.

## Muttenz: Ausschnitt
`areas/muttenz.json` enthält nur den Bereich zwischen Geispelgasse, Rothausstrasse, Bahnhof, Birsfelderstrasse und Höhenwartweg (rund 31 km), ohne Sackgassen am Rand. Die Rohdatei wurde mit `build_network.py` und der Umgebungsvariable `PRUNE_RAND=datei.json` gebaut (`{"poly": [[x,y],...], "rand": 150}`; Koordinaten in Metern ab dem Ursprung).

## Klau-Bonus
In der Verwaltung gibt es den Schalter «Jeder Läufer darf einmal Abschnitte klauen» (Dauer einstellbar, Standard 5 Minuten). Ist er an, kann jeder Läufer einmal seinen Bonus starten, auf seiner Läufer-Seite (mit Bestätigung durch zweimaliges Tippen) oder durch den Spielleiter in der Verwaltung. Solange sein Zeitfenster läuft, übernimmt er Abschnitte anderer Läufer, wenn er sie wie üblich abläuft (mindestens drei von vier Teilstücken, und nur Teilstücke aus dem Zeitfenster zählen). Geklaute Abschnitte holt kein später nachgesendeter Zeitstempel zurück, doch ein anderer Läufer kann sie in seinem eigenen Bonus wieder klauen. Die Hauptseite zeigt oben die laufenden Countdowns und an jeder Läuferkarte «Bonus bereit», den Countdown oder «Bonus benutzt». Beim Zurücksetzen des Spiels werden die Bonus-Fenster gelöscht, die Einstellung bleibt.

## Countdown beim Start
Startet die Verwaltung das Spiel, zählt die Hauptseite zuerst 30 Sekunden herunter (grosse Zahl über der Karte, am Ende «LOS!»). Die Spielzeit beginnt erst nach dem Countdown, Positionen davor zählen nicht. In der Verwaltung gibt es dafür das Feld «Countdown in Sekunden» (0 bis 300). Die Voreinstellung lässt sich mit der Umgebungsvariable `COUNTDOWN_S` ändern.
