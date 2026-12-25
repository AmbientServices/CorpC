# CorpC

Public domain books as a ready-to-serve static site: the web explorer of
[AtomicFileDatabase](https://github.com/AmbientServices/AtomicFileDatabase) and a fully indexed store to read and search with it.
There is no source code here, only built output.

**Try it: <https://ambientservices.github.io/CorpC/>**

| Path | What it is |
|---|---|
| `index.html`, `lib/`, `media-sw.js` | the built web explorer |
| `explorer.html` | the same explorer in one file |
| `content/` | the store: books, pictures and every index, as a read-only frozen copy |

**Rights.** The books are from [Standard Ebooks](https://standardebooks.org/), which publishes books believed to be in the public domain
in the United States and dedicates its own work to the public domain (CC0). A book may still be in copyright in other countries. Each
book ends with a credit and this notice. This site is not affiliated with Standard Ebooks.

## Open it

Serve this folder with any static file server and open `index.html`; it opens `content/` by itself. For example:

```sh
git clone -c core.longpaths=true https://github.com/AmbientServices/CorpC
cd CorpC
python -m http.server 8080 --bind 127.0.0.1
```

Then go to <http://127.0.0.1:8080/>.

## Refresh it

Do not edit `content/` or the explorer files by hand; both are generated. With clones of
[DownloadCorpC](https://github.com/AmbientServices/DownloadCorpC) and AtomicFileDatabase beside this one:

```sh
python DownloadCorpC/corpc.py fetch                        # from DownloadCorpC: get the books named in books.txt
python DownloadCorpC/corpc.py build                        # and write corpus/CorpC
pwsh AtomicFileDatabase/DevTools/Update-CorpC.ps1          # new store and the current web explorer: build, commit, push
pwsh AtomicFileDatabase/DevTools/Update-CorpC.ps1 -ExplorerOnly   # only the web explorer, over the store already here
```
