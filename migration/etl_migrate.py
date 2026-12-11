#!/usr/bin/env python3
"""
===============================================================================
ETL IDEMPOTENTE DE MIGRACIÓN — CEMENTERIO MUNICIPAL DE ONCATIVO (ETAPA 3)
===============================================================================
Lee EXCLUSIVAMENTE los respaldos nativos XLSX/JSON verificados en la Etapa 1
(nunca GViz), genera miniaturas WebP optimizadas, carga datos en PostgreSQL
(Supabase o local) preservando 100% de la información original e inconsistencias,
y sube las fotografías al bucket privado de Supabase Storage.

Modos de ejecución:
  --dry-run                Simulación completa + generación de miniaturas WebP (sin escribir en BD)
  --execute-db             Carga transaccional idempotente en PostgreSQL (usa env DATABASE_URL)
  --upload-storage         Sube originales JPEG + miniaturas WebP a Supabase Storage privado
                           (usa env SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY)
  --rollback-lote CODIGO   Revierte limpiamente un lote ya importado en PostgreSQL

IMPORTANTE: No imprime datos personales (PII), contraseñas ni claves en consola.
"""
import argparse
import concurrent.futures
import datetime
import hashlib
import json
import os
import re
import sys
from collections import Counter

from PIL import Image, ImageOps

DEFAULT_BACKUPS_DIR = "/home/antigravity/respaldos_cementerio/2026-12-10"

# Grupos de nicheras que figuran en el SVG legado vs los 30 grupos reales
SVG_GRUPOS = {
    "1", "2", "3", "4", "10", "11", "12", "13", "14", "15", "16", "17",
    "18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28"
}
PLANTA_BAJA_GRUPOS = {"15", "16", "17"}
PLANTA_ALTA_GRUPOS = {"18", "19", "20"}

PLACEHOLDER_FALLECIDOS = {"-", "--", "sin datos", "s/d", "vacio", "vacío", "n/a", "ninguno"}


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_sha256sums(folder: str) -> dict:
    sums_path = os.path.join(folder, "SHA256SUMS.txt")
    if not os.path.exists(sums_path):
        raise FileNotFoundError(f"No se encontró {sums_path}")
    verified = 0
    failed = []
    with open(sums_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            expected, rel = line.split(None, 1)
            rel = rel.strip()
            full = os.path.join(folder, rel)
            if not os.path.exists(full) or sha256_file(full) != expected:
                failed.append(rel)
            else:
                verified += 1
    if failed:
        raise RuntimeError(f"Falló verificación SHA-256 en {folder}: {len(failed)} archivos")
    return {"carpeta": os.path.basename(folder), "verificados": verified}


def clean_str(val) -> str:
    if val is None:
        return ""
    if isinstance(val, float) and val.is_integer():
        return str(int(val))
    s = str(val).strip()
    if re.fullmatch(r"\d+\.0", s):
        s = s[:-2]
    return s


def clean_phone_digits(raw: str):
    if not raw:
        return None
    # Si contiene separadores de múltiples teléfonos (/ o ; o "y"), no inventar uno único
    if re.search(r"[/;]|(?:\s+[yY]\s+)", raw):
        return None
    digits = re.sub(r"\D+", "", raw)
    return digits if len(digits) >= 6 else None


def normalize_categoria_panteon(raw: str):
    s = raw.strip().upper()
    if not s:
        return ("sin_especificar", True, "Categoría vacía en planilla de Panteones")
    if s in ("PANTEON", "PANTEÓN"):
        return ("panteon", False, None)
    if "PANTEON" in s or "PANTEÓN" in s:
        return ("panteon", True, f"Variante tipográfica normalizada a panteon ({raw!r})")
    if s == "NICHERA":
        return ("nichera", False, None)
    if s.startswith("NICHER"):
        return ("nichera", True, f"Variante tipográfica normalizada a nichera ({raw!r})")
    if s in ("TUMULO", "TÚMULO"):
        return ("tumulo", False, None)
    return ("otra", True, f"Categoría no contemplada ({raw!r})")


def normalize_regimen(raw: str):
    s = raw.strip().lower()
    if not s or s in ("-", "sin datos", "s/d", "0"):
        return ("desconocido", True, f"Régimen ausente o ambiguo ({raw!r})")
    if s in ("perpetuo", "perpetua"):
        return ("perpetuo", False, None)
    if s in ("peepetuo", "pereptuo", "pepetuo", "perepetuo"):
        return ("perpetuo", True, f"Typo ortográfico normalizado a perpetuo ({raw!r})")
    if s in ("alquilado", "alquiler"):
        return ("alquilado", False, None)
    if s == "prestado":
        return ("prestado", True, "Unidad en condición de préstamo (revisar marco administrativo)")
    if "perpetu" in s and "concesi" in s:
        return ("otro", True, f"Régimen compuesto ambiguo ({raw!r})")
    return ("otro", True, f"Régimen no estándar ({raw!r})")


def parse_fecha(raw: str):
    """Retorna (iso_date_or_None, es_valida_bool, nota_inconsistencia_or_None)."""
    if not raw:
        return (None, True, None)
    s = raw.strip()
    if s in ("-", "0"):
        return (None, True, None)
    # ISO YYYY-MM-DD o YYYY-MM-DDTHH:MM:SS
    m_iso = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    if m_iso:
        try:
            dt = datetime.date(int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3)))
            if 1850 <= dt.year <= 2150:
                return (dt.isoformat(), True, None)
            return (None, False, f"Fecha fuera de rango razonable ({s})")
        except ValueError:
            return (None, False, f"Fecha ISO calendario inválido ({s})")

    # DD/MM/YYYY o DD-MM-YYYY
    m_dmy = re.fullmatch(r"(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})", s)
    if m_dmy:
        d, m, y = int(m_dmy.group(1)), int(m_dmy.group(2)), int(m_dmy.group(3))
        if y < 100:
            y = 2000 + y if y <= 50 else 1900 + y
        try:
            dt = datetime.date(y, m, d)
            if 1850 <= dt.year <= 2150:
                return (dt.isoformat(), True, f"Fecha textual convertida desde formato DD/MM/YYYY")
        except ValueError:
            pass
        return (None, False, f"Fecha DD/MM/YYYY inválida")

    return (None, False, f"Valor de fecha no interpretable ({re.sub(r'[0-9]', 'N', s)[:40]})")


def normalize_estado_conservacion(raw: str):
    s = raw.strip().lower()
    if not s or s == "-":
        return "sin_especificar"
    if "muy buen" in s:
        return "muy_bueno"
    if s in ("bueno", "buena"):
        return "bueno"
    if "regular" in s:
        return "regular"
    if "muy mal" in s:
        return "muy_malo"
    if "destru" in s or "ruinos" in s:
        return "destruido_ruinoso"
    if "herrumb" in s or "occid" in s or "oxid" in s:
        return "deteriorado_herrumbrado"
    if "malo" in s or "roto" in s:
        return "malo"
    if "renov" in s:
        return "renovado"
    return "sin_especificar"


def is_complex_fallecido_text(s: str) -> bool:
    return bool(re.search(r"[/+;(\n]|\b[yY]\b", s))


def generate_webp_thumbnails(backups_dir: str, max_width: int = 600, quality: int = 78) -> dict:
    fotos_dir = os.path.join(backups_dir, "fotografias")
    thumbs_dir = os.path.join(backups_dir, "fotografias_miniaturas")
    inv_path = os.path.join(fotos_dir, "inventario_fotografias.json")
    inv = json.load(open(inv_path, "r", encoding="utf-8"))

    generated = 0
    reused = 0
    total_thumb_bytes = 0
    dimensions = {}

    for item in inv:
        if item["estado"] != "DESCARGADA_OK" or not item.get("archivo_local"):
            continue
        src = os.path.join(fotos_dir, item["archivo_local"])
        sec = item["sector_archivo"]
        base = os.path.splitext(os.path.basename(item["archivo_local"]))[0]
        dst_dir = os.path.join(thumbs_dir, sec)
        os.makedirs(dst_dir, exist_ok=True)
        dst = os.path.join(dst_dir, f"{base}.webp")

        with Image.open(src) as im:
            im_t = ImageOps.exif_transpose(im)
            w, h = im_t.size
            dimensions[item["archivo_local"]] = (w, h)
            if not os.path.exists(dst):
                if im_t.mode not in ("RGB", "RGBA"):
                    im_t = im_t.convert("RGB")
                if w > max_width:
                    new_h = max(1, int(round(h * (max_width / w))))
                    im_t = im_t.resize((max_width, new_h), Image.Resampling.LANCZOS)
                im_t.save(dst, format="WEBP", quality=quality, method=4)
                generated += 1
            else:
                reused += 1
        total_thumb_bytes += os.path.getsize(dst)

    return {
        "miniaturas_generadas": generated,
        "miniaturas_reutilizadas": reused,
        "total_miniaturas": generated + reused,
        "total_bytes_miniaturas": total_thumb_bytes,
        "total_mb_miniaturas": round(total_thumb_bytes / (1024 * 1024), 2),
        "dimensions": dimensions,
    }


def extract_rows_from_json(json_path: str):
    wb = json.load(open(json_path, "r", encoding="utf-8"))
    hoja = wb["hojas"][0]
    control = {}
    if len(wb["hojas"]) > 1:
        for r in wb["hojas"][1]["registros"]:
            k = clean_str(r["celdas"].get("CAMPO", {}).get("valor"))
            v = clean_str(r["celdas"].get("VALOR", {}).get("valor"))
            if k:
                control[k] = v
    rows = []
    for r in hoja["registros"]:
        celdas = r["celdas"]
        has_any = any(
            (clean_str(c.get("valor")) != "") or bool(c.get("hipervinculo"))
            for c in celdas.values()
        )
        if has_any:
            rows.append((r["_row_index"], celdas))
    return wb, hoja["nombre_hoja"], rows, control


def prepare_staging_payload(backups_dir: str, thumb_info: dict) -> dict:
    """Parsea los 5 respaldos JSON + inventario de fotos en estructuras listas para dry-run o carga SQL."""
    planillas_dir = os.path.join(backups_dir, "planillas")
    fotos_dir = os.path.join(backups_dir, "fotografias")

    # 1. PANTEONES
    p_path = os.path.join(planillas_dir, "01_panteones.json")
    _, p_hoja, p_rows, _ = extract_rows_from_json(p_path)
    p_nums = Counter(clean_str(c.get("N°.", {}).get("valor")) for _, c in p_rows if clean_str(c.get("N°.", {}).get("valor")))
    p_repeated_nums = {k for k, v in p_nums.items() if v > 1}

    panteones_parsed = []
    panteones_incons = []

    for row_idx, c in p_rows:
        num = clean_str(c.get("N°.", {}).get("valor"))
        titular = clean_str(c.get("Titular", {}).get("valor"))
        direccion = clean_str(c.get("Dirección", {}).get("valor"))
        cpostal = clean_str(c.get("C.Postal", {}).get("valor"))
        tel_raw = clean_str(c.get("Teléfono", {}).get("valor"))
        cat_raw = clean_str(c.get("Categoría", {}).get("valor"))
        cal_raw = clean_str(c.get("Cal.", {}).get("valor"))
        zona_raw = clean_str(c.get("Zona", {}).get("valor"))
        gfi_raw = clean_str(c.get("Gru/FI. Período", {}).get("valor"))
        vto_raw = clean_str(c.get("FEC.VTO", {}).get("valor"))
        obs_raw = clean_str(c.get("Obervaciones", {}).get("valor"))

        cat_norm, cat_rev, cat_msg = normalize_categoria_panteon(cat_raw)
        reg_norm, reg_rev, reg_msg = normalize_regimen(gfi_raw)
        vto_iso, vto_valid, vto_msg = parse_fecha(vto_raw)

        req_rev = False
        if num in p_repeated_nums:
            req_rev = True
            panteones_incons.append(("01_panteones.xlsx", p_hoja, row_idx, "N°.", "numero_repetido", "advertencia", num, "Número físico repetido en Panteones; conservado sin fusionar"))
        if cat_rev:
            req_rev = True
            panteones_incons.append(("01_panteones.xlsx", p_hoja, row_idx, "Categoría", "categoria_ambigua", "advertencia", cat_raw, cat_msg))
        if reg_rev:
            req_rev = True
            panteones_incons.append(("01_panteones.xlsx", p_hoja, row_idx, "Gru/FI. Período", "regimen_ambiguo", "advertencia", gfi_raw, reg_msg))
        if not vto_valid:
            req_rev = True
            panteones_incons.append(("01_panteones.xlsx", p_hoja, row_idx, "FEC.VTO", "fecha_invalida", "error", vto_raw, vto_msg))

        sector_code = None
        if zona_raw.upper() == "NORTE":
            sector_code = "ZONA_NORTE"
        elif zona_raw.upper() == "SUR":
            sector_code = "ZONA_SUR"

        cuerpos = []
        for idx_c in range(1, 7):
            col_name = f"Cuerpo {idx_c}"
            sv = clean_str(c.get(col_name, {}).get("valor"))
            if not sv:
                continue
            if sv.lower() in PLACEHOLDER_FALLECIDOS:
                panteones_incons.append(("01_panteones.xlsx", p_hoja, row_idx, col_name, "fallecido_texto_ambiguo", "info", sv, "Placeholder en celda de cuerpo omitido sin crear fallecido"))
                continue
            amb = is_complex_fallecido_text(sv)
            if amb:
                panteones_incons.append(("01_panteones.xlsx", p_hoja, row_idx, col_name, "fallecido_texto_ambiguo", "info", "[texto compuesto conservado]", "Celda con delimitadores/paréntesis conservada íntegramente sin partición automática"))
            cuerpos.append({
                "orden": idx_c,
                "columna": col_name,
                "nombre": sv,
                "texto_original": sv,
                "requiere_revision": amb,
            })

        raw_snapshot = {k: v.get("valor") for k, v in c.items() if clean_str(v.get("valor")) != ""}
        panteones_parsed.append({
            "origen_planilla": "01_panteones.xlsx",
            "origen_hoja": p_hoja,
            "origen_fila": row_idx,
            "numero_original": num or None,
            "categoria_normalizada": cat_norm,
            "categoria_original": cat_raw or None,
            "sector_code": sector_code,
            "grupo_num": None,
            "zona_original": zona_raw or None,
            "grupo_original": None,
            "calle_original": cal_raw or None,
            "fila_original": None,
            "observaciones": obs_raw or None,
            "dato_col_extra": None,
            "datos_origen_jsonb": raw_snapshot,
            "requiere_revision": req_rev,
            "titular": {
                "nombre": titular,
                "direccion": direccion or None,
                "codigo_postal": cpostal or None,
                "telefono_original": tel_raw or None,
                "telefono_principal": clean_phone_digits(tel_raw),
            } if titular and titular != "-" else None,
            "concesion": {
                "regimen_normalizado": reg_norm,
                "regimen_original": gfi_raw or None,
                "fecha_vencimiento": vto_iso,
                "fecha_vencimiento_original": vto_raw or None,
                "fecha_vencimiento_valida": vto_valid,
                "estado_administrativo": "dato_invalido" if not vto_valid else ("perpetuo" if reg_norm == "perpetuo" else "pendiente_revision"),
                "observaciones": None,
                "requiere_revision": reg_rev or (not vto_valid),
            },
            "cuerpos": cuerpos,
        })

    # 2. NICHERAS
    n_path = os.path.join(planillas_dir, "02_nicheras.json")
    _, n_hoja, n_rows, _ = extract_rows_from_json(n_path)
    n_nums = Counter(clean_str(c.get("N°", {}).get("valor")) for _, c in n_rows if clean_str(c.get("N°", {}).get("valor")))
    n_repeated_nums = {k for k, v in n_nums.items() if v > 1}

    nicheras_parsed = []
    nicheras_incons = []

    for row_idx, c in n_rows:
        num = clean_str(c.get("N°", {}).get("valor"))
        grupo = clean_str(c.get("grupo", {}).get("valor"))
        calle = clean_str(c.get("calle", {}).get("valor"))
        fila = clean_str(c.get("fila", {}).get("valor"))
        titular = clean_str(c.get("Titular", {}).get("valor"))
        direccion = clean_str(c.get("direccion", {}).get("valor"))
        # Acepta tanto 'Concesiones' (título actualizado) como 'COL_7' (respaldo Etapa 1)
        conces_extra = clean_str((c.get("Concesiones") or c.get("COL_7") or {}).get("valor"))
        vto_raw = clean_str(c.get("fecha de vencimiento", {}).get("valor"))
        tipo_raw = clean_str(c.get("tipo", {}).get("valor"))
        tel_raw = clean_str(c.get("tel", {}).get("valor"))
        obs_raw = clean_str(c.get("observacion", {}).get("valor"))

        # Detectar fila de encabezado repetido incrustado
        if grupo.lower() == "grupo" and calle.lower() == "calle" and fila.lower() == "fila":
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "A..O", "encabezado_incrustado", "info", "Grupo/Calle/Fila", "Fila de encabezado repetido dentro de Nicheras; omitida como unidad"))
            continue

        reg_norm, reg_rev, reg_msg = normalize_regimen(tipo_raw)
        vto_iso, vto_valid, vto_msg = parse_fecha(vto_raw)

        req_rev = False
        if not num:
            req_rev = True
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "N°", "numero_vacio", "advertencia", "", "Unidad en Nicheras sin número en columna A"))
        elif num in n_repeated_nums:
            req_rev = True
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "N°", "numero_repetido", "info", num, "Número físico repetido en distinta ubicación (grupo/calle/fila); conservado sin fusionar"))

        grupo_num_clean = grupo if re.fullmatch(r"[1-9]|[12]\d|30", grupo) else None
        if not grupo_num_clean:
            req_rev = True
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "grupo", "otro", "advertencia", grupo, "Grupo fuera del rango 1..30 o vacío; grupo_id queda NULL"))

        if reg_rev:
            req_rev = True
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "tipo", "regimen_ambiguo", "advertencia", tipo_raw, reg_msg))

        if not vto_valid:
            req_rev = True
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "fecha de vencimiento", "fecha_invalida", "error", vto_raw, vto_msg))
        elif vto_msg:
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "fecha de vencimiento", "fecha_invalida", "info", vto_raw, vto_msg))

        if conces_extra:
            nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, "Concesiones", "columna_sin_encabezado", "info", "[valor conservado]", "Dato en columna G (Concesiones) preservado en concesiones_alquileres.observaciones y dato_col_extra_original"))

        # Estado administrativo inicial sin inferir perpetuidad si falta fecha
        if not vto_valid:
            est_adm = "dato_invalido"
        elif reg_norm == "perpetuo":
            est_adm = "perpetuo"
        elif vto_iso is None:
            est_adm = "sin_fecha_definida"
        else:
            est_adm = "pendiente_revision"

        cuerpos = []
        for idx_c in range(1, 5):
            col_name = f"fallecido {idx_c}"
            sv = clean_str(c.get(col_name, {}).get("valor"))
            if not sv:
                continue
            if sv.lower() in PLACEHOLDER_FALLECIDOS:
                nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, col_name, "fallecido_texto_ambiguo", "info", sv, "Placeholder literal en fallecido omitido sin crear persona"))
                continue
            amb = is_complex_fallecido_text(sv)
            if amb:
                nicheras_incons.append(("02_nicheras.xlsx", n_hoja, row_idx, col_name, "fallecido_texto_ambiguo", "info", "[texto compuesto conservado]", "Celda con delimitadores/paréntesis conservada íntegramente sin partición automática"))
            cuerpos.append({
                "orden": idx_c,
                "columna": col_name,
                "nombre": sv,
                "texto_original": sv,
                "requiere_revision": amb,
            })

        raw_snapshot = {k: v.get("valor") for k, v in c.items() if clean_str(v.get("valor")) != ""}
        nicheras_parsed.append({
            "origen_planilla": "02_nicheras.xlsx",
            "origen_hoja": n_hoja,
            "origen_fila": row_idx,
            "numero_original": num or None,
            "categoria_normalizada": "nicho",
            "categoria_original": tipo_raw or "Nicho",
            "sector_code": "GALERIAS_NICHERAS",
            "grupo_num": grupo_num_clean,
            "zona_original": None,
            "grupo_original": grupo or None,
            "calle_original": calle or None,
            "fila_original": fila or None,
            "observaciones": obs_raw or None,
            "dato_col_extra": conces_extra or None,
            "datos_origen_jsonb": raw_snapshot,
            "requiere_revision": req_rev,
            "titular": {
                "nombre": titular,
                "direccion": direccion or None,
                "codigo_postal": None,
                "telefono_original": tel_raw or None,
                "telefono_principal": clean_phone_digits(tel_raw),
            } if titular and titular != "-" else None,
            "concesion": {
                "regimen_normalizado": reg_norm,
                "regimen_original": tipo_raw or None,
                "fecha_vencimiento": vto_iso,
                "fecha_vencimiento_original": vto_raw or None,
                "fecha_vencimiento_valida": vto_valid,
                "estado_administrativo": est_adm,
                "observaciones": conces_extra or None,
                "requiere_revision": reg_rev or (not vto_valid) or (reg_norm == "alquilado" and vto_iso is None),
            },
            "cuerpos": cuerpos,
        })

    # 3. RELEVAMIENTO HISTÓRICO C1, C2, C3 + INVENTARIO FOTOGRÁFICO
    inv_fotos = json.load(open(os.path.join(fotos_dir, "inventario_fotografias.json"), encoding="utf-8"))
    foto_by_key = {(x["sector_archivo"], x["id_historico"]): x for x in inv_fotos}
    sha_counts = Counter(x["sha256"] for x in inv_fotos if x.get("sha256"))
    dup_shas = {k for k, v in sha_counts.items() if v > 1}

    historicos_lotes = []
    for sec_code, slug in (("C1", "03_historico_C1"), ("C2", "04_historico_C2"), ("C3", "05_historico_C3")):
        h_path = os.path.join(planillas_dir, f"{slug}.json")
        _, h_hoja, h_rows, h_control = extract_rows_from_json(h_path)
        items = []
        incons = []
        for row_idx, c in h_rows:
            id_h = clean_str(c.get("ID_HISTORICO", {}).get("valor"))
            sec_celda = clean_str(c.get("SECTOR", {}).get("valor")) or sec_code
            fila_h = clean_str(c.get("FILA", {}).get("valor"))
            calle_h = clean_str(c.get("CALLE", {}).get("valor"))
            denom_h = clean_str(c.get("DENOM", {}).get("valor"))
            estilo_h = clean_str(c.get("TIPO ESTRUCTURA Y ESTILO ARQ.", {}).get("valor"))
            fam_h = clean_str(c.get("FAMILIA", {}).get("valor"))
            fechas_h = clean_str(c.get("FECHAS", {}).get("valor"))
            placas_h = clean_str(c.get("PLACAS", {}).get("valor"))
            estado_h = clean_str(c.get("ESTADO DE CONS.", {}).get("valor"))
            foto_cell = c.get("FOTO", {})
            foto_ref = clean_str(foto_cell.get("hipervinculo") or foto_cell.get("valor"))
            obs_h = clean_str(c.get("OBS", {}).get("valor"))

            foto_meta = foto_by_key.get((sec_code, id_h))
            foto_obj = None
            req_rev = False

            if not foto_meta or foto_meta["estado"] != "DESCARGADA_OK":
                req_rev = True
                incons.append((f"{slug}.xlsx", h_hoja, row_idx, "FOTO", "foto_faltante", "info", "", f"Ficha {sec_code}/{id_h} sin fotografía; conservada para carga futura"))
            else:
                is_dup = foto_meta["sha256"] in dup_shas
                if is_dup:
                    req_rev = True
                    incons.append((f"{slug}.xlsx", h_hoja, row_idx, "FOTO", "foto_contenido_duplicado", "advertencia", foto_meta["sha256"][:12], f"Contenido fotográfico idéntico a otra ficha (conservada sin fusionar)"))
                rel_local = foto_meta["archivo_local"]
                base = os.path.splitext(os.path.basename(rel_local))[0]
                w, h = thumb_info["dimensions"].get(rel_local, (None, None))
                foto_obj = {
                    "storage_path_original": f"originales/historico/{sec_code}/{id_h}/{base}.jpg",
                    "storage_path_miniatura": f"miniaturas/historico/{sec_code}/{id_h}/{base}.webp",
                    "local_original": os.path.join(fotos_dir, rel_local),
                    "local_miniatura": os.path.join(backups_dir, "fotografias_miniaturas", sec_code, f"{base}.webp"),
                    "nombre_archivo_original": f"{base}.jpg",
                    "mime_type": foto_meta["mime"],
                    "tamano_bytes": foto_meta["bytes"],
                    "sha256": foto_meta["sha256"],
                    "ancho_px": w,
                    "alto_px": h,
                    "estado_archivo": "duplicado_contenido_en_revision" if is_dup else "disponible",
                }

            items.append({
                "origen_planilla": f"{slug}.xlsx",
                "origen_hoja": h_hoja,
                "origen_fila": row_idx,
                "sector_code_fk": f"HISTORICO_{sec_code}",
                "sector_codigo": sec_celda,
                "id_historico": id_h,
                "fila_original": fila_h or None,
                "calle_original": calle_h or None,
                "denominacion_original": denom_h or None,
                "tipo_estructura_estilo": estilo_h or None,
                "familia_titular_historico": fam_h or None,
                "fechas_registradas": fechas_h or None,
                "placas_transcripcion": placas_h or None,
                "estado_conservacion_normalizado": normalize_estado_conservacion(estado_h),
                "estado_conservacion_original": estado_h or None,
                "foto_referencia_original": "[url_drive_respaldada]" if foto_ref else None,
                "observaciones": obs_h or None,
                "requiere_revision": req_rev,
                "foto": foto_obj,
            })

        historicos_lotes.append({
            "codigo_lote": f"ETL_V1_{slug.upper()}",
            "fuente_nombre": f"{slug}.xlsx",
            "fuente_hoja": h_hoja,
            "hash_sha256": sha256_file(os.path.join(planillas_dir, f"{slug}.xlsx")),
            "metadatos_control": h_control,
            "items": items,
            "inconsistencias": incons,
        })

    return {
        "lotes_operativos": [
            {
                "codigo_lote": "ETL_V1_01_PANTEONES",
                "fuente_nombre": "01_panteones.xlsx",
                "fuente_hoja": p_hoja,
                "hash_sha256": sha256_file(os.path.join(planillas_dir, "01_panteones.xlsx")),
                "metadatos_control": {},
                "filas_leidas": len(p_rows),
                "items": panteones_parsed,
                "inconsistencias": panteones_incons,
            },
            {
                "codigo_lote": "ETL_V1_02_NICHERAS",
                "fuente_nombre": "02_nicheras.xlsx",
                "fuente_hoja": n_hoja,
                "hash_sha256": sha256_file(os.path.join(planillas_dir, "02_nicheras.xlsx")),
                "metadatos_control": {},
                "filas_leidas": len(n_rows),
                "items": nicheras_parsed,
                "inconsistencias": nicheras_incons,
            },
        ],
        "lotes_historicos": historicos_lotes,
    }


def _chunks(seq, size=400):
    for i in range(0, len(seq), size):
        yield seq[i:i + size]


def execute_db_migration(payload: dict, database_url: str) -> dict:
    import psycopg
    from psycopg.types.json import Jsonb

    summary = {"lotes": [], "reconciliacion": {}}

    with psycopg.connect(database_url, autocommit=False) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.audit_context', 'etl_migracion_etapa3', true)")

            # 1. Sembrar catálogo de sectores
            sectores_base = [
                ("ZONA_NORTE", "Zona Norte (Padrón Panteones)", "administrativo", "Zona Norte registrada en planilla Panteones"),
                ("ZONA_SUR", "Zona Sur (Padrón Panteones)", "administrativo", "Zona Sur registrada en planilla Panteones"),
                ("GALERIAS_NICHERAS", "Galerías de Nicheras", "administrativo", "Galerías de nichos grupos 1 a 30"),
                ("HISTORICO_C1", "Sector Patrimonial C1", "historico", "Relevamiento histórico Sector C1"),
                ("HISTORICO_C2", "Sector Patrimonial C2", "historico", "Relevamiento histórico Sector C2"),
                ("HISTORICO_C3", "Sector Patrimonial C3", "historico", "Relevamiento histórico Sector C3"),
            ]
            sector_ids = {}
            for cod, nom, tipo, desc in sectores_base:
                cur.execute(
                    """
                    INSERT INTO public.sectores (codigo, nombre, tipo_sector, descripcion)
                    VALUES (%s, %s, %s::public.enum_tipo_sector, %s)
                    ON CONFLICT (codigo) DO UPDATE SET nombre = EXCLUDED.nombre
                    RETURNING id
                    """,
                    (cod, nom, tipo, desc),
                )
                sector_ids[cod] = cur.fetchone()[0]

            # 2. Sembrar los 30 grupos reales de nicheras
            grupo_ids = {}
            for gnum in range(1, 31):
                gs = str(gnum)
                gcod = f"G-{gnum:02d}"
                planta = "planta_baja" if gs in PLANTA_BAJA_GRUPOS else ("planta_alta" if gs in PLANTA_ALTA_GRUPOS else ("desconocido" if gs == "28" else "unica"))
                svg_ref = f"GRUPO_{gs}" if gs in SVG_GRUPOS else None
                cur.execute(
                    """
                    INSERT INTO public.grupos_galerias (codigo, numero_grupo, nombre, sector_id, planta_nivel, referencia_mapa_svg)
                    VALUES (%s, %s, %s, %s, %s, %s)
                    ON CONFLICT (codigo) DO UPDATE SET numero_grupo = EXCLUDED.numero_grupo
                    RETURNING id
                    """,
                    (gcod, gs, f"Grupo {gs}", sector_ids["GALERIAS_NICHERAS"], planta, svg_ref),
                )
                grupo_ids[gs] = cur.fetchone()[0]
        conn.commit()

        # 3. Cargar lotes operativos (Panteones y Nicheras) por bloques de 400 filas
        for lote in payload["lotes_operativos"]:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.audit_context', %s, true)", (f"etl_{lote['codigo_lote']}",))
                cur.execute(
                    """
                    INSERT INTO public.importaciones_lotes (
                        codigo_lote, fuente_nombre, fuente_hoja, hash_archivo_sha256, estado,
                        total_filas_leidas, metadatos_control
                    ) VALUES (%s, %s, %s, %s, 'en_proceso', %s, %s)
                    ON CONFLICT (codigo_lote) DO UPDATE
                       SET hash_archivo_sha256 = EXCLUDED.hash_archivo_sha256,
                           estado = 'en_proceso',
                           total_filas_leidas = EXCLUDED.total_filas_leidas
                    RETURNING id
                    """,
                    (lote["codigo_lote"], lote["fuente_nombre"], lote["fuente_hoja"], lote["hash_sha256"], lote["filas_leidas"], Jsonb(lote["metadatos_control"])),
                )
                lote_id = cur.fetchone()[0]

                cur.execute(
                    "DELETE FROM public.importaciones_inconsistencias WHERE importacion_lote_id = %s AND estado_revision = 'pendiente'",
                    (lote_id,),
                )

                inserted = 0
                updated = 0
                unidad_id_by_fila = {}

                # 3.1 Bulk upsert unidades_funerarias
                for chunk in _chunks(lote["items"], 350):
                    placeholders = []
                    params = []
                    for it in chunk:
                        sec_id = sector_ids.get(it["sector_code"]) if it["sector_code"] else None
                        grp_id = grupo_ids.get(it["grupo_num"]) if it["grupo_num"] else None
                        placeholders.append(
                            "(%s, %s::public.enum_categoria_unidad, %s, %s, %s, %s, %s, %s, %s, NULL, false, 'pendiente_relevamiento', %s, %s, %s, %s, %s, %s, %s, %s)"
                        )
                        params.extend([
                            it["numero_original"], it["categoria_normalizada"], it["categoria_original"],
                            sec_id, grp_id, it["zona_original"], it["grupo_original"], it["calle_original"], it["fila_original"],
                            it["observaciones"], it["dato_col_extra"], Jsonb(it["datos_origen_jsonb"]),
                            lote_id, it["origen_planilla"], it["origen_hoja"], it["origen_fila"], it["requiere_revision"],
                        ])
                    cur.execute(
                        f"""
                        INSERT INTO public.unidades_funerarias (
                            numero_original, categoria_normalizada, categoria_original,
                            sector_id, grupo_id, zona_original, grupo_original, calle_original, fila_original,
                            capacidad_fisica, capacidad_verificada, estado_disponibilidad,
                            observaciones, dato_col_extra_original, datos_origen_jsonb,
                            importacion_lote_id, origen_planilla, origen_hoja, origen_fila, requiere_revision
                        ) VALUES {", ".join(placeholders)}
                        ON CONFLICT (origen_planilla, origen_hoja, origen_fila)
                        WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL AND origen_fila IS NOT NULL
                        DO UPDATE SET
                            numero_original = EXCLUDED.numero_original,
                            categoria_normalizada = EXCLUDED.categoria_normalizada,
                            categoria_original = EXCLUDED.categoria_original,
                            sector_id = EXCLUDED.sector_id,
                            grupo_id = EXCLUDED.grupo_id,
                            observaciones = EXCLUDED.observaciones,
                            dato_col_extra_original = EXCLUDED.dato_col_extra_original,
                            datos_origen_jsonb = EXCLUDED.datos_origen_jsonb,
                            requiere_revision = EXCLUDED.requiere_revision
                        RETURNING origen_fila, id, (xmax = 0) AS was_inserted
                        """,
                        params,
                    )
                    for ofila, uid, was_ins in cur.fetchall():
                        unidad_id_by_fila[ofila] = uid
                        if was_ins:
                            inserted += 1
                        else:
                            updated += 1

                # 3.2 Bulk upsert titulares + unidad_titulares
                items_con_titular = [it for it in lote["items"] if it["titular"]]
                titular_id_by_fila = {}
                for chunk in _chunks(items_con_titular, 400):
                    placeholders = []
                    params = []
                    for it in chunk:
                        t = it["titular"]
                        placeholders.append("(%s, %s, %s, %s, %s, %s, %s, %s, %s)")
                        params.extend([
                            t["nombre"], t["telefono_principal"], t["telefono_original"],
                            t["direccion"], t["codigo_postal"], lote_id,
                            it["origen_planilla"], it["origen_hoja"], it["origen_fila"],
                        ])
                    cur.execute(
                        f"""
                        INSERT INTO public.titulares (
                            nombre_completo, telefono_principal, telefono_original,
                            direccion, codigo_postal, importacion_lote_id,
                            origen_planilla, origen_hoja, origen_fila
                        ) VALUES {", ".join(placeholders)}
                        ON CONFLICT (origen_planilla, origen_hoja, origen_fila)
                        WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL AND origen_fila IS NOT NULL
                        DO UPDATE SET
                            nombre_completo = EXCLUDED.nombre_completo,
                            telefono_principal = EXCLUDED.telefono_principal,
                            telefono_original = EXCLUDED.telefono_original,
                            direccion = EXCLUDED.direccion,
                            codigo_postal = EXCLUDED.codigo_postal
                        RETURNING origen_fila, id
                        """,
                        params,
                    )
                    for ofila, tid in cur.fetchall():
                        titular_id_by_fila[ofila] = tid

                for chunk in _chunks(items_con_titular, 500):
                    placeholders = []
                    params = []
                    for it in chunk:
                        uid = unidad_id_by_fila[it["origen_fila"]]
                        tid = titular_id_by_fila[it["origen_fila"]]
                        placeholders.append("(%s, %s, 'titular_principal', true)")
                        params.extend([uid, tid])
                    cur.execute(
                        f"""
                        INSERT INTO public.unidad_titulares (unidad_id, titular_id, rol_titularidad, es_vigente)
                        VALUES {", ".join(placeholders)}
                        ON CONFLICT (unidad_id, titular_id, rol_titularidad) WHERE es_vigente = true
                        DO NOTHING
                        """,
                        params,
                    )

                # 3.3 Bulk upsert concesiones_alquileres
                for chunk in _chunks(lote["items"], 400):
                    placeholders = []
                    params = []
                    for it in chunk:
                        uid = unidad_id_by_fila[it["origen_fila"]]
                        conc = it["concesion"]
                        placeholders.append(
                            "(%s, %s::public.enum_regimen_concesion, %s, %s, %s, %s, true, %s::public.enum_estado_concesion, %s, %s, %s)"
                        )
                        params.extend([
                            uid, conc["regimen_normalizado"], conc["regimen_original"],
                            conc["fecha_vencimiento"], conc["fecha_vencimiento_original"], conc["fecha_vencimiento_valida"],
                            conc["estado_administrativo"], conc["observaciones"], conc["requiere_revision"], lote_id,
                        ])
                    cur.execute(
                        f"""
                        INSERT INTO public.concesiones_alquileres (
                            unidad_id, regimen_normalizado, regimen_original,
                            fecha_vencimiento, fecha_vencimiento_original, fecha_vencimiento_valida,
                            es_vigente, estado_administrativo, observaciones, requiere_revision, importacion_lote_id
                        ) VALUES {", ".join(placeholders)}
                        ON CONFLICT (unidad_id) WHERE es_vigente = true
                        DO UPDATE SET
                            regimen_normalizado = EXCLUDED.regimen_normalizado,
                            regimen_original = EXCLUDED.regimen_original,
                            fecha_vencimiento = EXCLUDED.fecha_vencimiento,
                            fecha_vencimiento_original = EXCLUDED.fecha_vencimiento_original,
                            fecha_vencimiento_valida = EXCLUDED.fecha_vencimiento_valida,
                            estado_administrativo = EXCLUDED.estado_administrativo,
                            observaciones = EXCLUDED.observaciones,
                            requiere_revision = EXCLUDED.requiere_revision
                        """,
                        params,
                    )

                # 3.4 Bulk upsert fallecidos + ocupaciones_fallecidos
                flat_cuerpos = []
                for it in lote["items"]:
                    uid = unidad_id_by_fila[it["origen_fila"]]
                    for c_item in it["cuerpos"]:
                        flat_cuerpos.append((it["origen_planilla"], it["origen_hoja"], it["origen_fila"], uid, c_item))

                fall_id_by_key = {}
                for chunk in _chunks(flat_cuerpos, 400):
                    placeholders = []
                    params = []
                    for oplan, ohoja, ofila, uid, c_item in chunk:
                        placeholders.append("(%s, %s, %s, %s, %s, %s, %s, %s)")
                        params.extend([
                            c_item["nombre"], c_item["texto_original"], c_item["requiere_revision"],
                            lote_id, oplan, ohoja, ofila, c_item["columna"],
                        ])
                    cur.execute(
                        f"""
                        INSERT INTO public.fallecidos (
                            nombre_completo, texto_original_celda, requiere_revision,
                            importacion_lote_id, origen_planilla, origen_hoja, origen_fila, origen_columna
                        ) VALUES {", ".join(placeholders)}
                        ON CONFLICT (origen_planilla, origen_hoja, origen_fila, origen_columna)
                        WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL
                          AND origen_fila IS NOT NULL AND origen_columna IS NOT NULL
                        DO UPDATE SET
                            nombre_completo = EXCLUDED.nombre_completo,
                            texto_original_celda = EXCLUDED.texto_original_celda,
                            requiere_revision = EXCLUDED.requiere_revision
                        RETURNING origen_fila, origen_columna, id
                        """,
                        params,
                    )
                    for ofila, ocol, fid in cur.fetchall():
                        fall_id_by_key[(ofila, ocol)] = fid

                for chunk in _chunks(flat_cuerpos, 500):
                    placeholders = []
                    params = []
                    for _, _, ofila, uid, c_item in chunk:
                        fid = fall_id_by_key[(ofila, c_item["columna"])]
                        placeholders.append("(%s, %s, %s, true)")
                        params.extend([fid, uid, c_item["orden"]])
                    cur.execute(
                        f"""
                        INSERT INTO public.ocupaciones_fallecidos (fallecido_id, unidad_id, posicion_orden, activa)
                        VALUES {", ".join(placeholders)}
                        ON CONFLICT (fallecido_id) WHERE activa = true
                        DO NOTHING
                        """,
                        params,
                    )

                # 3.5 Bulk insert inconsistencias del lote
                for chunk in _chunks(lote["inconsistencias"], 500):
                    placeholders = []
                    params = []
                    for inc in chunk:
                        placeholders.append("(%s, %s, %s, %s, %s, %s::public.enum_tipo_inconsistencia, %s, %s, %s)")
                        params.extend([lote_id, *inc])
                    cur.execute(
                        f"""
                        INSERT INTO public.importaciones_inconsistencias (
                            importacion_lote_id, origen_planilla, origen_hoja, origen_fila, origen_columna,
                            tipo_inconsistencia, severidad, valor_original, descripcion
                        ) VALUES {", ".join(placeholders)}
                        """,
                        params,
                    )

                final_status = "completado_con_observaciones" if lote["inconsistencias"] else "completado"
                cur.execute(
                    """
                    UPDATE public.importaciones_lotes
                       SET estado = %s::public.enum_estado_importacion,
                           total_insertados = %s,
                           total_actualizados = %s,
                           total_inconsistencias = %s,
                           finalizado_at = now()
                     WHERE id = %s
                    """,
                    (final_status, inserted, updated, len(lote["inconsistencias"]), lote_id),
                )
                summary["lotes"].append({
                    "codigo_lote": lote["codigo_lote"],
                    "insertados": inserted,
                    "actualizados": updated,
                    "inconsistencias": len(lote["inconsistencias"]),
                })
            conn.commit()

        # 4. Cargar lotes históricos C1, C2, C3 + fotografías en bloque
        for hlote in payload["lotes_historicos"]:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.audit_context', %s, true)", (f"etl_{hlote['codigo_lote']}",))
                cur.execute(
                    """
                    INSERT INTO public.importaciones_lotes (
                        codigo_lote, fuente_nombre, fuente_hoja, hash_archivo_sha256, estado,
                        total_filas_leidas, metadatos_control
                    ) VALUES (%s, %s, %s, %s, 'en_proceso', %s, %s)
                    ON CONFLICT (codigo_lote) DO UPDATE
                       SET hash_archivo_sha256 = EXCLUDED.hash_archivo_sha256,
                           estado = 'en_proceso',
                           total_filas_leidas = EXCLUDED.total_filas_leidas,
                           metadatos_control = EXCLUDED.metadatos_control
                    RETURNING id
                    """,
                    (hlote["codigo_lote"], hlote["fuente_nombre"], hlote["fuente_hoja"], hlote["hash_sha256"], len(hlote["items"]), Jsonb(hlote["metadatos_control"])),
                )
                lote_id = cur.fetchone()[0]
                cur.execute(
                    "DELETE FROM public.importaciones_inconsistencias WHERE importacion_lote_id = %s AND estado_revision = 'pendiente'",
                    (lote_id,),
                )

                inserted = 0
                updated = 0
                hist_id_by_key = {}

                for chunk in _chunks(hlote["items"], 300):
                    placeholders = []
                    params = []
                    for it in chunk:
                        placeholders.append(
                            "(%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::public.enum_estado_conservacion, %s, %s, %s, NULL, false, %s, %s, %s, %s, %s)"
                        )
                        params.extend([
                            sector_ids[it["sector_code_fk"]], it["sector_codigo"], it["id_historico"],
                            it["fila_original"], it["calle_original"], it["denominacion_original"],
                            it["tipo_estructura_estilo"], it["familia_titular_historico"],
                            it["fechas_registradas"], it["placas_transcripcion"],
                            it["estado_conservacion_normalizado"], it["estado_conservacion_original"],
                            it["foto_referencia_original"], it["observaciones"], it["requiere_revision"],
                            lote_id, it["origen_planilla"], it["origen_hoja"], it["origen_fila"],
                        ])
                    cur.execute(
                        f"""
                        INSERT INTO public.relevamiento_historico (
                            sector_id, sector_codigo, id_historico, fila_original, calle_original,
                            denominacion_original, tipo_estructura_estilo, familia_titular_historico,
                            fechas_registradas, placas_transcripcion,
                            estado_conservacion_normalizado, estado_conservacion_original,
                            foto_referencia_original, observaciones,
                            unidad_funeraria_id, vinculo_unidad_verificado, requiere_revision,
                            importacion_lote_id, origen_planilla, origen_hoja, origen_fila
                        ) VALUES {", ".join(placeholders)}
                        ON CONFLICT (sector_codigo, id_historico) DO UPDATE SET
                            fila_original = EXCLUDED.fila_original,
                            calle_original = EXCLUDED.calle_original,
                            denominacion_original = EXCLUDED.denominacion_original,
                            tipo_estructura_estilo = EXCLUDED.tipo_estructura_estilo,
                            familia_titular_historico = EXCLUDED.familia_titular_historico,
                            fechas_registradas = EXCLUDED.fechas_registradas,
                            placas_transcripcion = EXCLUDED.placas_transcripcion,
                            estado_conservacion_normalizado = EXCLUDED.estado_conservacion_normalizado,
                            estado_conservacion_original = EXCLUDED.estado_conservacion_original,
                            observaciones = EXCLUDED.observaciones,
                            requiere_revision = EXCLUDED.requiere_revision
                        RETURNING sector_codigo, id_historico, id, (xmax = 0) AS was_inserted
                        """,
                        params,
                    )
                    for sc, idh, hid, was_ins in cur.fetchall():
                        hist_id_by_key[(sc, idh)] = hid
                        if was_ins:
                            inserted += 1
                        else:
                            updated += 1

                fotos_chunkable = [it for it in hlote["items"] if it["foto"]]
                for chunk in _chunks(fotos_chunkable, 300):
                    placeholders = []
                    params = []
                    for it in chunk:
                        hid = hist_id_by_key[(it["sector_codigo"], it["id_historico"])]
                        f = it["foto"]
                        placeholders.append(
                            "(%s, 'cementerio-fotos', %s, %s, %s, %s, %s, %s, %s, %s, true, 1, %s::public.enum_estado_fotografia)"
                        )
                        params.extend([
                            hid, f["storage_path_original"], f["storage_path_miniatura"],
                            f["nombre_archivo_original"], f["mime_type"], f["tamano_bytes"],
                            f["sha256"], f["ancho_px"], f["alto_px"], f["estado_archivo"],
                        ])
                    cur.execute(
                        f"""
                        INSERT INTO public.fotografias (
                            relevamiento_historico_id, storage_bucket, storage_path_original,
                            storage_path_miniatura, nombre_archivo_original, mime_type,
                            tamano_bytes, sha256, ancho_px, alto_px, es_principal, orden, estado_archivo
                        ) VALUES {", ".join(placeholders)}
                        ON CONFLICT (storage_path_original) DO UPDATE SET
                            storage_path_miniatura = EXCLUDED.storage_path_miniatura,
                            sha256 = EXCLUDED.sha256,
                            tamano_bytes = EXCLUDED.tamano_bytes,
                            estado_archivo = EXCLUDED.estado_archivo
                        """,
                        params,
                    )

                for chunk in _chunks(hlote["inconsistencias"], 500):
                    placeholders = []
                    params = []
                    for inc in chunk:
                        placeholders.append("(%s, %s, %s, %s, %s, %s::public.enum_tipo_inconsistencia, %s, %s, %s)")
                        params.extend([lote_id, *inc])
                    cur.execute(
                        f"""
                        INSERT INTO public.importaciones_inconsistencias (
                            importacion_lote_id, origen_planilla, origen_hoja, origen_fila, origen_columna,
                            tipo_inconsistencia, severidad, valor_original, descripcion
                        ) VALUES {", ".join(placeholders)}
                        """,
                        params,
                    )

                final_status = "completado_con_observaciones" if hlote["inconsistencias"] else "completado"
                cur.execute(
                    """
                    UPDATE public.importaciones_lotes
                       SET estado = %s::public.enum_estado_importacion,
                           total_insertados = %s,
                           total_actualizados = %s,
                           total_inconsistencias = %s,
                           finalizado_at = now()
                     WHERE id = %s
                    """,
                    (final_status, inserted, updated, len(hlote["inconsistencias"]), lote_id),
                )
                summary["lotes"].append({
                    "codigo_lote": hlote["codigo_lote"],
                    "insertados": inserted,
                    "actualizados": updated,
                    "inconsistencias": len(hlote["inconsistencias"]),
                })
            conn.commit()

        # 5. Reconciliación post-carga
        with conn.cursor() as cur:
            queries = {
                "sectores": "SELECT count(*) FROM public.sectores",
                "grupos_galerias": "SELECT count(*) FROM public.grupos_galerias",
                "unidades_funerarias": "SELECT count(*) FROM public.unidades_funerarias",
                "titulares": "SELECT count(*) FROM public.titulares",
                "titulares_con_telefono": "SELECT count(*) FROM public.titulares WHERE telefono_original IS NOT NULL",
                "titulares_con_direccion": "SELECT count(*) FROM public.titulares WHERE direccion IS NOT NULL",
                "unidad_titulares": "SELECT count(*) FROM public.unidad_titulares",
                "fallecidos": "SELECT count(*) FROM public.fallecidos",
                "ocupaciones_activas": "SELECT count(*) FROM public.ocupaciones_fallecidos WHERE activa = true",
                "concesiones_vigentes": "SELECT count(*) FROM public.concesiones_alquileres WHERE es_vigente = true",
                "concesiones_con_fecha_valida": "SELECT count(*) FROM public.concesiones_alquileres WHERE fecha_vencimiento IS NOT NULL AND fecha_vencimiento_valida = true",
                "concesiones_con_fecha_invalida": "SELECT count(*) FROM public.concesiones_alquileres WHERE fecha_vencimiento_valida = false",
                "relevamiento_historico": "SELECT count(*) FROM public.relevamiento_historico",
                "fotografias": "SELECT count(*) FROM public.fotografias",
                "importaciones_lotes": "SELECT count(*) FROM public.importaciones_lotes",
                "importaciones_inconsistencias": "SELECT count(*) FROM public.importaciones_inconsistencias",
                "auditoria_operaciones": "SELECT count(*) FROM public.auditoria_operaciones",
                "db_size_bytes": "SELECT pg_database_size(current_database())",
            }
            for k, q in queries.items():
                cur.execute(q)
                summary["reconciliacion"][k] = cur.fetchone()[0]
            summary["reconciliacion"]["db_size_mb"] = round(summary["reconciliacion"]["db_size_bytes"] / (1024 * 1024), 2)

    return summary


def rollback_lote(codigo_lote: str, database_url: str) -> dict:
    import psycopg

    deleted = {}
    with psycopg.connect(database_url, autocommit=False) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.audit_context', %s, true)", (f"rollback_{codigo_lote}",))
            cur.execute("SELECT id FROM public.importaciones_lotes WHERE codigo_lote = %s", (codigo_lote,))
            row = cur.fetchone()
            if not row:
                raise RuntimeError(f"Lote {codigo_lote} no encontrado")
            lote_id = row[0]

            steps = [
                ("importaciones_inconsistencias", "DELETE FROM public.importaciones_inconsistencias WHERE importacion_lote_id = %s"),
                ("fotografias", "DELETE FROM public.fotografias WHERE relevamiento_historico_id IN (SELECT id FROM public.relevamiento_historico WHERE importacion_lote_id = %s)"),
                ("relevamiento_historico", "DELETE FROM public.relevamiento_historico WHERE importacion_lote_id = %s"),
                ("concesiones_renovaciones", "DELETE FROM public.concesiones_renovaciones WHERE concesion_id IN (SELECT id FROM public.concesiones_alquileres WHERE importacion_lote_id = %s)"),
                ("concesiones_alquileres", "DELETE FROM public.concesiones_alquileres WHERE importacion_lote_id = %s"),
                ("ocupaciones_fallecidos", "DELETE FROM public.ocupaciones_fallecidos WHERE fallecido_id IN (SELECT id FROM public.fallecidos WHERE importacion_lote_id = %s)"),
                ("fallecidos", "DELETE FROM public.fallecidos WHERE importacion_lote_id = %s"),
                ("unidad_titulares", "DELETE FROM public.unidad_titulares WHERE unidad_id IN (SELECT id FROM public.unidades_funerarias WHERE importacion_lote_id = %s)"),
                ("titulares", "DELETE FROM public.titulares WHERE importacion_lote_id = %s"),
                ("unidades_funerarias", "DELETE FROM public.unidades_funerarias WHERE importacion_lote_id = %s"),
            ]
            for name, sql in steps:
                cur.execute(sql, (lote_id,))
                deleted[name] = cur.rowcount

            cur.execute(
                "UPDATE public.importaciones_lotes SET estado = 'revertido', finalizado_at = now() WHERE id = %s",
                (lote_id,),
            )
        conn.commit()
    return {"codigo_lote": codigo_lote, "estado": "revertido", "eliminados": deleted}


def upload_to_supabase_storage(payload: dict, supabase_url: str, service_role_key: str, workers: int = 6) -> dict:
    import requests

    base = supabase_url.rstrip("/")
    headers_base = {
        "Authorization": f"Bearer {service_role_key}",
        "apikey": service_role_key,
        "x-upsert": "true",
    }

    tasks = []
    for hlote in payload["lotes_historicos"]:
        for it in hlote["items"]:
            f = it.get("foto")
            if not f:
                continue
            tasks.append((f["local_original"], f["storage_path_original"], f["mime_type"]))
            tasks.append((f["local_miniatura"], f["storage_path_miniatura"], "image/webp"))

    def upload_one(t):
        local_path, storage_path, mime = t
        url = f"{base}/storage/v1/object/cementerio-fotos/{storage_path}"
        with open(local_path, "rb") as fh:
            data = fh.read()
        resp = requests.post(url, headers={**headers_base, "Content-Type": mime}, data=data, timeout=60)
        return (storage_path, resp.status_code, resp.status_code in (200, 201))

    ok = 0
    errors = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for storage_path, status, is_ok in ex.map(upload_one, tasks):
            if is_ok:
                ok += 1
            else:
                errors.append({"path": storage_path, "http_status": status})

    return {
        "total_objetos_planificados": len(tasks),
        "subidos_ok": ok,
        "errores": len(errors),
        "detalle_errores": errors[:10],
    }


def upload_to_supabase_storage_s3(payload: dict, s3_endpoint: str, access_key: str, secret_key: str, region: str = "sa-east-1", workers: int = 8) -> dict:
    import boto3
    from botocore.config import Config

    cfg = Config(
        signature_version="s3v4",
        s3={"addressing_style": "path"},
        request_checksum_calculation="when_required",
        response_checksum_validation="when_required",
        max_pool_connections=max(16, workers * 2),
    )
    s3 = boto3.client(
        "s3",
        endpoint_url=s3_endpoint,
        aws_access_key_id=access_key.strip(),
        aws_secret_access_key=secret_key.strip(),
        region_name=region,
        config=cfg,
    )

    # Listar objetos ya existentes en el bucket para idempotencia
    existing = {}
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket="cementerio-fotos"):
        for obj in page.get("Contents", []):
            existing[obj["Key"]] = obj["Size"]

    tasks = []
    for hlote in payload["lotes_historicos"]:
        for it in hlote["items"]:
            f = it.get("foto")
            if not f:
                continue
            tasks.append((f["local_original"], f["storage_path_original"], f["mime_type"], f["sha256"]))
            tasks.append((f["local_miniatura"], f["storage_path_miniatura"], "image/webp", None))

    def upload_one(t):
        local_path, storage_path, mime, sha = t
        fsize = os.path.getsize(local_path)
        if existing.get(storage_path) == fsize:
            return (storage_path, "skipped", True, None)
        extra = {"ContentType": mime, "CacheControl": "private, max-age=3600"}
        if sha:
            extra["Metadata"] = {"sha256": sha}
        try:
            with open(local_path, "rb") as fh:
                s3.put_object(Bucket="cementerio-fotos", Key=storage_path, Body=fh.read(), **extra)
            return (storage_path, "uploaded", True, None)
        except Exception as e:
            return (storage_path, "error", False, f"{type(e).__name__}: {str(e)[:120]}")

    uploaded = 0
    skipped = 0
    errors = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for storage_path, status, is_ok, err in ex.map(upload_one, tasks):
            if status == "uploaded":
                uploaded += 1
            elif status == "skipped":
                skipped += 1
            else:
                errors.append({"path": storage_path, "error": err})

    return {
        "total_objetos_planificados": len(tasks),
        "subidos_nuevos": uploaded,
        "omitidos_ya_existentes": skipped,
        "errores": len(errors),
        "detalle_errores": errors[:10],
    }


def main():
    parser = argparse.ArgumentParser(description="ETL Idempotente Cementerio Municipal de Oncativo")
    parser.add_argument("--backups-dir", default=DEFAULT_BACKUPS_DIR)
    parser.add_argument("--dry-run", action="store_true", help="Valida checksums, genera miniaturas WebP y resume carga sin escribir BD")
    parser.add_argument("--execute-db", action="store_true", help="Ejecuta migración transaccional idempotente en PostgreSQL (env DATABASE_URL)")
    parser.add_argument("--upload-storage", action="store_true", help="Sube originales + miniaturas vía REST API (env SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)")
    parser.add_argument("--upload-storage-s3", action="store_true", help="Sube originales + miniaturas vía protocolo S3 (env SUPABASE_S3_ENDPOINT + SUPABASE_S3_ACCESS_KEY_ID + SUPABASE_S3_SECRET_ACCESS_KEY)")
    parser.add_argument("--s3-region", default="sa-east-1")
    parser.add_argument("--rollback-lote", default=None, help="Revierte un lote específico por codigo_lote")
    args = parser.parse_args()

    if not any([args.dry_run, args.execute_db, args.upload_storage, args.upload_storage_s3, args.rollback_lote]):
        parser.print_help()
        sys.exit(1)

    if args.rollback_lote:
        db_url = os.environ.get("DATABASE_URL")
        if not db_url:
            raise SystemExit("Falta variable de entorno DATABASE_URL")
        res = rollback_lote(args.rollback_lote, db_url)
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return

    # 1. Verificar integridad SHA-256 de respaldos de Etapa 1
    sha_checks = [
        verify_sha256sums(os.path.join(args.backups_dir, "planillas")),
        verify_sha256sums(os.path.join(args.backups_dir, "fotografias")),
    ]

    # 2. Generar/verificar miniaturas WebP
    thumb_info = generate_webp_thumbnails(args.backups_dir)

    # 3. Parsear los 5 respaldos
    payload = prepare_staging_payload(args.backups_dir, thumb_info)

    out = {
        "sha256_verificados": sha_checks,
        "miniaturas_webp": {k: v for k, v in thumb_info.items() if k != "dimensions"},
        "dry_run_resumen": {
            "panteones_unidades": len(payload["lotes_operativos"][0]["items"]),
            "panteones_inconsistencias": len(payload["lotes_operativos"][0]["inconsistencias"]),
            "nicheras_unidades": len(payload["lotes_operativos"][1]["items"]),
            "nicheras_inconsistencias": len(payload["lotes_operativos"][1]["inconsistencias"]),
            "historico_total": sum(len(x["items"]) for x in payload["lotes_historicos"]),
            "historico_fotos": sum(1 for x in payload["lotes_historicos"] for it in x["items"] if it["foto"]),
            "historico_inconsistencias": sum(len(x["inconsistencias"]) for x in payload["lotes_historicos"]),
            "inconsistencias_por_tipo": dict(Counter(
                inc[4]
                for group in (payload["lotes_operativos"] + payload["lotes_historicos"])
                for inc in group["inconsistencias"]
            )),
        },
    }

    if args.execute_db:
        db_url = os.environ.get("DATABASE_URL")
        if not db_url:
            raise SystemExit("Falta variable de entorno DATABASE_URL")
        out["db_migracion"] = execute_db_migration(payload, db_url)

    if args.upload_storage:
        supa_url = os.environ.get("SUPABASE_URL")
        supa_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
        if not supa_url or not supa_key:
            raise SystemExit("Faltan variables de entorno SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY")
        out["storage_upload"] = upload_to_supabase_storage(payload, supa_url, supa_key)

    if args.upload_storage_s3:
        s3_ep = os.environ.get("SUPABASE_S3_ENDPOINT")
        ak = os.environ.get("SUPABASE_S3_ACCESS_KEY_ID")
        sk = os.environ.get("SUPABASE_S3_SECRET_ACCESS_KEY")
        if not s3_ep or not ak or not sk:
            raise SystemExit("Faltan variables SUPABASE_S3_ENDPOINT, SUPABASE_S3_ACCESS_KEY_ID y/o SUPABASE_S3_SECRET_ACCESS_KEY")
        out["storage_upload_s3"] = upload_to_supabase_storage_s3(payload, s3_ep, ak, sk, region=args.s3_region)

    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
