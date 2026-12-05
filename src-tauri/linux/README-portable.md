# YiziMarkdown Linux 免安装包 / Portable Linux package

解压后直接运行，不需要安装：

```bash
tar -xzf YiziMarkdown_*_linux-*.tar.gz
cd YiziMarkdown
chmod +x yizimarkdown
./yizimarkdown
```

## 运行依赖 / Runtime dependencies

Linux 版仍然需要系统提供 WebKitGTK 和 GTK。大多数桌面发行版已经预装；如果启动失败，可按发行版安装：

```bash
# Ubuntu / Debian
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-2

# Fedora
sudo dnf install webkit2gtk4.1 gtk3 libappindicator-gtk3 librsvg2

# Arch
sudo pacman -S webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg
```

如果仍提示缺少库，运行 `ldd ./yizimarkdown | grep "not found"` 查看具体缺哪个包。

> tar 包是“免安装”而不是“零依赖”：系统需要 WebKitGTK。若希望单文件分发，请优先使用 AppImage。

## 可选：桌面菜单 / Desktop entry

`YiziMarkdown.desktop` 是可选文件。把整个目录放到固定位置后，编辑其中的 `Exec=` 为绝对路径，再复制到：

```bash
cp YiziMarkdown.desktop ~/.local/share/applications/
```

或者把当前目录加入 `PATH` 后直接运行 `yizimarkdown`。

## 数据位置 / Data location

用户配置、模板、技能与主题放在 `~/Documents/yizimarkdown/`（若该目录不存在则退回 `~/.local/share/yizimarkdown/`），不会写进解压目录。
