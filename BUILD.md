# Сборка и проверка

## Инструменты

Проверенная конфигурация — Windows x64, .NET SDK 8.0.422, Node.js 24.22.0, npm 11.19.1 и Python 3.11 x64. На Windows 10/11 для приложения нужны .NET Framework 4.8 и WebView2 Evergreen. Сборка использует NuGet reference assemblies и не требует Visual Studio C++ или Rust. WebView2 и Go заменяют отдельный нативный медиадвижок. [Архитектура](ARCHITECTURE.md)

Из корня исходного проекта выполните в PowerShell:

```powershell
.\scripts\build.ps1
```

Команда использует `npm ci`, проверяет TypeScript, упаковывает локальный интерфейс, восстанавливает NuGet в locked mode, собирает Release x64 и формирует в `dist` однофайловый portable EXE, полный portable ZIP и ZIP исходников с файлом SHA256SUMS. Ядро требует доступ к реестрам пакетов при первичной сборке. После установки зависимости для вызова приложению не загружаются из npm, NuGet или CDN.

## Выпуск обновления Portable

После повышения номера версии и проверок запустите `./scripts/build.ps1 -Publish`. Сборка оставляет два последних релиза в `dist` и переносит остальные в `release-archive`. Публикация подписывает portable-версию ключом Windows-пользователя, обновляет каталог `%LOCALAPPDATA%\MeshTalk.Release\feed` и хранит в нём два последних EXE. Версия после публикации связана с одним SHA-256. Для исправления выпуска используйте следующий номер.

Клиенты ищут обновления по адресу из `desktop/UpdateFeed.txt`: это последний релиз на GitHub (`https://github.com/ekshenXV/mira/releases/latest/download/`). После публикации создайте релиз с тегом `v<версия>` и приложите к нему `latest.json` и `Mira-<версия>-win-x64-portable.exe` из каталога `feed`, а также ZIP и `SHA256SUMS.txt` из `dist`. Клиент проверяет подпись `latest.json` и SHA-256 EXE, поэтому подменить выпуск без ключа нельзя. Подписывающий ключ хранится в `%LOCALAPPDATA%\MeshTalk.Release\update-key.dpapi` и в репозиторий не входит. Версии до 1.1.117 получают обновления с прежнего сервера (`scripts/serve-updates.mjs`), пока он работает.

Для однофайловой поставки упаковщик собирает тот же проект с параметром `Compact=true` и включает ZIP с ресурсами в исполняемый файл. Клиент читает две управляемые библиотеки WebView2 из памяти. В каталоге профиля он хранит нативный загрузчик WebView2, интерфейс и лицензии, проверяя их содержимое перед повторным использованием. Упаковщик проверяет размер готового EXE по строгому порогу в 1 000 000 байт.

Номер выпуска задаётся в `package.json`. Его читают проект C#, упаковщик и тесты. После изменения выполните `npm install --package-lock-only`.

Версии зависимостей фиксируются в `global.json`, `package-lock.json`, `desktop/packages.lock.json`. Нативные версии медиадвижка и исправления WebRTC определяет установленный Evergreen Runtime. Сборка включает проверяемый по SHA-256 официальный загрузчик WebView2 версии 1.3.319.43. Он используется с согласия пользователя при отсутствии Runtime. [Поставка WebView2](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)

## Повторить тесты

```powershell
npm test
node tests/call.mjs group 3
node tests/call.mjs crash 3
node tests/desktop.mjs
node tests/desktop.mjs compact
node tests/rooms.mjs
node tests/rejoin.mjs
node tests/relay.mjs
node tests/portmap.mjs
node tests/screen.mjs 5 motion limit=8
node tests/screen-old.mjs
node tests/chat.mjs
node tests/settings.mjs <версия>
node tests/update.mjs <прежняя версия> <новая версия>
node tests/audio.mjs
node tests/bench.mjs
node tests/nativebench.mjs
node tests/latency.mjs
node tests/soak.mjs 10
.\tests\rebuild.ps1
```

Для браузерных тестов нужен Chrome или путь в `CHROME_PATH`. Клиенты работают в отдельных временных профилях, захватывают синтетический сигнал, используют настоящие WebRTC и кодек. GUI-тест открывает два изолированных экземпляра собранного EXE. Результаты измерений находятся в `tests/results`. Проверка через внешние точки встречи запускается отдельно командой `node tests/public.mjs`.

Для проверок зависимостей используйте `npm audit` и `dotnet list desktop/MeshTalk.csproj package --vulnerable --include-transitive`.

Скрипт `tests/rebuild.ps1` распаковывает архив исходников во временный каталог, заново собирает его и сравнивает SHA-256 всех трёх артефактов. Для воспроизводимости упаковщик задаёт неизменные даты файлов внутри ZIP.

## Лицензии зависимостей

В приложение входят nostr-tools (Unlicense), библиотеки noble и scure/base (MIT) и распространяемые компоненты Microsoft WebView2 по условиям SDK Microsoft. Пакет `ws` для отдельного bootstrap-сервера имеет лицензию MIT. TypeScript (Apache-2.0), esbuild (MIT), Playwright (Apache-2.0) и Python используются при разработке или тестировании. В portable EXE и ZIP находятся тексты лицензий и уведомления поставляемых в них компонентов. [nostr-tools](https://github.com/nbd-wtf/nostr-tools) · [WebView2](https://www.nuget.org/packages/Microsoft.Web.WebView2/)
