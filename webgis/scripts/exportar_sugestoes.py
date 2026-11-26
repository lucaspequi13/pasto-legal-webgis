"""Converte os piquetes do ParcelAnything (Vinícius) em fazenda de demonstração com SUGESTÕES.

Lê a saída do modo Auto (`piquetes_finais_cercas_retas_*.shp`) de uma fazenda da pasta
`results/` do repo https://github.com/vieiramesquita/sentinel2ParcelAnything e grava um
GeoJSON que o mapa abre no modo demonstração (`#fazenda=<nome>`):

- 1 `rural_property`: contorno da fazenda (união das parcelas, sem os buracos), já que
  o `results/` não traz o polígono do CAR;
- N `suggestion`: piquetes candidatos, com `area_ha`, `is_pasture` e `engine`
  (o mesmo formato do contrato do segmentador).

Uso (precisa de geopandas, só para gerar o arquivo):
    python exportar_sugestoes.py CAMINHO/results/GO-5211008-... itapirapua "Fazenda Itapirapuã (teste)"
    → grava webgis/frontend/public/demo-itapirapua.geojson
"""
import glob
import json
import sys
from pathlib import Path

import geopandas as gpd
from shapely.geometry import Polygon, mapping

if len(sys.argv) < 4:
    sys.exit(__doc__)

pasta, apelido, nome = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
arquivos = glob.glob(str(pasta / "piquetes_finais_cercas_retas_*.shp"))
if not arquivos:
    sys.exit(f"Não achei piquetes_finais_cercas_retas_*.shp em {pasta}")

parcelas = gpd.read_file(arquivos[0]).to_crs(4326)
cod_car = str(parcelas["cod_car"].iloc[0]) if "cod_car" in parcelas else pasta.name

uniao = parcelas.union_all()
contorno = max(getattr(uniao, "geoms", [uniao]), key=lambda g: g.area)
contorno = Polygon(contorno.exterior)  # sem buracos


def arredondar(geom, casas=7):
    return json.loads(json.dumps(mapping(geom)), parse_float=lambda x: round(float(x), casas))


features = [
    {
        "type": "Feature",
        "id": "fazenda",
        "properties": {"feature_type": "rural_property", "feature_id": cod_car, "name": nome},
        "geometry": arredondar(contorno),
    }
]
for i, linha in enumerate(parcelas.itertuples(), start=1):
    features.append(
        {
            "type": "Feature",
            "id": f"sug-{i}",
            "properties": {
                "feature_type": "suggestion",
                "area_ha": round(float(linha.area_ha), 2),
                "is_pasture": bool(getattr(linha, "is_pasto", 1)),
                "engine": "ParcelAnything (Auto) · HQ-SAM + Sentinel-2",
            },
            "geometry": arredondar(linha.geometry),
        }
    )

saida = Path(__file__).resolve().parents[1] / "frontend" / "public" / f"demo-{apelido}.geojson"
saida.write_text(json.dumps({"type": "FeatureCollection", "features": features}, ensure_ascii=False))
print(f"{len(features) - 1} sugestões → {saida}")
