FROM node:22-slim AS build

WORKDIR /app

# 의존성 설치 (빌드에 devDeps 필요)
COPY package.json package-lock.json* ./
RUN npm install

# 소스 복사 + 빌드
COPY . .
# 개발용 패키지와 onnxruntime 의 GPU용·다른 OS용 파일(480MB)은 실행에 안 쓴다
# kordoc 의 선택 의존성(optional)은 남긴다. 빼면 그림 변환이 빠져 문서를 읽은 결과가 달라진다
RUN npm run build && npm prune --omit=dev && test -f dist/parse-child.js \
 && find node_modules/onnxruntime-node/bin \( -name darwin -o -name win32 -o -name arm64 -o -name '*_cuda.so' -o -name '*_tensorrt.so' \) -prune -exec rm -rf {} +

# 실행 단계엔 /app 만 옮긴다 (설치 캐시와 chown 으로 두 벌이 된 파일이 이미지에 남지 않게)
FROM node:22-slim
WORKDIR /app
# non-root 실행 (node 이미지 기본 제공 uid 1000)
COPY --from=build --chown=node:node /app ./
USER node

ENV PORT=8080
EXPOSE 8080

CMD ["node", "dist/server.js"]
