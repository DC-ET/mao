#!/bin/sh
# init 容器：把镜像内 /out 的静态产物同步到挂载卷 /dist（先清后拷，保证版本一致）。
set -eu

if [ ! -d /out ] || [ -z "$(ls -A /out 2>/dev/null)" ]; then
  echo "ERROR: build output /out is empty" >&2
  exit 1
fi

mkdir -p /dist
rm -rf /dist/*
cp -a /out/. /dist/
echo "dist synced: $(ls /dist | head -5 | tr '\n' ' ')"
