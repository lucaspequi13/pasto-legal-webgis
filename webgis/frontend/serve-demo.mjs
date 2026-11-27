// Roda o "ng serve" e, quando o mapa sobe, mostra os links das fazendas de demonstração.
// Uso: npm run demo   (aceita os mesmos argumentos do ng serve, ex.: npm run demo -- --host 0.0.0.0)
import { spawn } from 'node:child_process';

const FAZENDAS = [
  ['Fazenda teste · desenhar à mão', ''],
  ['Itapirapuã · sugestões do satélite', '#fazenda=itapirapua'],
];

const ng = spawn('npx', ['ng', 'serve', ...process.argv.slice(2)], { shell: true, stdio: ['inherit', 'pipe', 'inherit'] });
let mostrou = false;

ng.stdout.on('data', (pedaco) => {
  const texto = pedaco.toString();
  process.stdout.write(texto);
  const m = /Local:\s+(\S+)/.exec(texto.replace(/\x1b\[[0-9;]*m/g, ''));
  if (m && !mostrou) {
    mostrou = true;
    const base = m[1];
    console.log('\n  Fazendas de demonstração (escolha uma):');
    for (const [nome, hash] of FAZENDAS) console.log(`  ➜ ${nome.padEnd(36)} ${base}${hash}`);
    console.log('');
  }
});

ng.on('exit', (codigo) => process.exit(codigo ?? 0));
