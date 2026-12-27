#!/bin/bash
# Сборка стандартного Debian-пакета wb-mycontrol_1.1.0_all.deb
# для установки на контроллеры Wiren Board командой dpkg -i.

set -e

VERSION="1.1.0"
PKG_NAME="wb-mycontrol_${VERSION}_all"
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="/tmp/${PKG_NAME}"

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/DEBIAN" "$BUILD_DIR/opt/wb-mycontrol" "$BUILD_DIR/etc/wb-mycontrol" "$BUILD_DIR/etc/systemd/system"

cp -r "$SRC_DIR/wb_mycontrol" "$BUILD_DIR/opt/wb-mycontrol/"
cp "$SRC_DIR/deploy/wb-mycontrol.service" "$BUILD_DIR/etc/systemd/system/"

cat > "$BUILD_DIR/DEBIAN/control" <<EOF
Package: wb-mycontrol
Version: ${VERSION}
Section: utils
Priority: optional
Architecture: all
Depends: python3
Maintainer: Integrator
Description: Sobstvennyy modul avtomatizatsii dlya Wiren Board (vyklyuchateli, svet, shtory, teplyy pol)
EOF

cat > "$BUILD_DIR/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
systemctl daemon-reload || true
systemctl enable wb-mycontrol.service || true
systemctl restart wb-mycontrol.service || true
EOF
chmod 755 "$BUILD_DIR/DEBIAN/postinst"

dpkg-deb --build "$BUILD_DIR" "$SRC_DIR/${PKG_NAME}.deb"
echo "Пакет собран: $SRC_DIR/${PKG_NAME}.deb"
