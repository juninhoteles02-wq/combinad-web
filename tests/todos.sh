#!/bin/sh
# Roda todos os testes. Use antes de cada envio: sh tests/todos.sh
cd "$(dirname "$0")/.." || exit 1
falhou=0
for t in tests/*-test.js; do
  if timeout 90 node "$t" >/tmp/saida-teste.txt 2>&1; then echo "ok    $t"; else echo "FALHOU $t"; tail -8 /tmp/saida-teste.txt; falhou=1; fi
done
exit $falhou
