#!/usr/bin/env python3
"""Pure-stdlib ONNX -> marrow .pt2 converter for skills/autoskill/models/captcha/captcha-ctc.onnx."""
import json
import os
import struct
import sys
import zipfile

ONNX_PATH = sys.argv[1]
OUT_PT2 = sys.argv[2]

def read_varint(b, i):
    v = 0
    s = 0
    while True:
        x = b[i]
        i += 1
        v |= (x & 0x7F) << s
        if not (x & 0x80):
            return v, i
        s += 7

def parse_msg(b):
    i = 0
    out = []
    n = len(b)
    while i < n:
        k, i = read_varint(b, i)
        fn, wt = k >> 3, k & 7
        if wt == 0:
            v, i = read_varint(b, i)
            out.append((fn, wt, v))
        elif wt == 2:
            ln, i = read_varint(b, i)
            out.append((fn, wt, b[i:i + ln]))
            i += ln
        elif wt == 5:
            out.append((fn, wt, b[i:i + 4]))
            i += 4
        elif wt == 1:
            out.append((fn, wt, b[i:i + 8]))
            i += 8
        else:
            raise ValueError(f"unsupported wire type {wt}")
    return out

def parse_tensor(b):
    name = ""
    dims = []
    dt = 0
    raw = b""
    floats = []
    ints = []
    for fn, wt, v in parse_msg(b):
        if fn == 1:
            dims.append(v if v < (1 << 63) else v - (1 << 64))
        elif fn == 2:
            dt = v
        elif fn == 4:
            if wt == 2:
                floats.extend(struct.unpack("<" + "f" * (len(v) // 4), v))
            elif wt == 5:
                floats.append(struct.unpack("<f", v)[0])
        elif fn == 7:
            if wt == 2:
                ints.extend(struct.unpack("<" + "q" * (len(v) // 8), v))
            elif wt == 0:
                ints.append(v if v < (1 << 63) else v - (1 << 64))
        elif fn == 8:
            name = v.decode("utf-8")
        elif fn == 9:
            raw = v
    if raw:
        if dt == 1:
            floats = list(struct.unpack("<" + "f" * (len(raw) // 4), raw))
        elif dt == 7:
            ints = list(struct.unpack("<" + "q" * (len(raw) // 8), raw))
    else:
        if dt == 1:
            raw = struct.pack("<" + "f" * len(floats), *floats)
        elif dt == 7:
            raw = struct.pack("<" + "q" * len(ints), *ints)
    return {"name": name, "dt": dt, "dims": dims, "raw": raw, "floats": floats, "ints": ints}

def parse_attr(b):
    name = ""
    val = None
    for fn, wt, v in parse_msg(b):
        if fn == 1:
            name = v.decode("utf-8")
        elif fn == 2:
            val = struct.unpack("<f", v)[0]
        elif fn == 3:
            val = v if v < (1 << 63) else v - (1 << 64)
        elif fn == 4:
            val = v.decode("utf-8", "replace")
        elif fn == 5:
            val = parse_tensor(v)
        elif fn == 7:
            val = list(struct.unpack("<" + "f" * (len(v) // 4), v))
        elif fn == 8:
            if val is None:
                val = []
            if wt == 2:
                j = 0
                while j < len(v):
                    x, j = read_varint(v, j)
                    val.append(x if x < (1 << 63) else x - (1 << 64))
            else:
                val.append(v if v < (1 << 63) else v - (1 << 64))
    return name, val

data = open(ONNX_PATH, "rb").read()
graph_bytes = [v for fn, wt, v in parse_msg(data) if fn == 7][0]

raw_inits = {}
onnx_nodes = []
inputs = []
outputs = []

for fn, wt, v in parse_msg(graph_bytes):
    if fn == 1:
        ins, outs, op, attrs = [], [], "", {}
        for nfn, nwt, nv in parse_msg(v):
            if nfn == 1:
                ins.append(nv.decode("utf-8"))
            elif nfn == 2:
                outs.append(nv.decode("utf-8"))
            elif nfn == 4:
                op = nv.decode("utf-8")
            elif nfn == 5:
                an, av = parse_attr(nv)
                attrs[an] = av
        onnx_nodes.append((op, ins, outs, attrs))
    elif fn == 5:
        t = parse_tensor(v)
        raw_inits[t["name"]] = t
    elif fn == 11:
        inputs.append([sv.decode() for sfn, swt, sv in parse_msg(v) if sfn == 1][0])
    elif fn == 12:
        outputs.append([sv.decode() for sfn, swt, sv in parse_msg(v) if sfn == 1][0])

# Map initializer / tensor names cleanly (avoid slashes/dots breaking anything)
weight_blobs = {}
weight_cfg = {}
alias = {}  # Identity & Shape folding map

def resolve(nm):
    while nm in alias:
        nm = alias[nm]
    return nm

def ensure_weight(onnx_name):
    nm = resolve(onnx_name)
    if nm in weight_cfg:
        return nm
    t = raw_inits[nm]
    # marrow pt2 dtype enum: 7 = F32, 5 = I64
    if t["dt"] == 1:
        pt2_dt = 7
        raw = t["raw"]
    elif t["dt"] == 7:
        # Convert i64 helper tensors (e.g. scalar float constants) only if used as tensor
        pt2_dt = 5
        raw = t["raw"]
    else:
        raise ValueError(f"unsupported init dtype {t['dt']} for {nm}")
    idx = len(weight_blobs)
    path_name = f"w_{idx}"
    weight_blobs[path_name] = raw
    weight_cfg[nm] = {
        "path_name": path_name,
        "use_pickle": False,
        "tensor_meta": {
            "dtype": pt2_dt,
            "sizes": [{"as_int": d} for d in t["dims"]],
        },
    }
    return nm

def arg_tensor(name):
    return {"as_tensor": {"name": resolve(name)}}

def inp_t(k, name):
    return {"name": k, "arg": arg_tensor(name)}

def inp_opt_t(k, name):
    if name:
        return {"name": k, "arg": {"as_optional_tensor": arg_tensor(name)}}
    return {"name": k, "arg": {"as_none": True}}

def inp_ints(k, vals):
    return {"name": k, "arg": {"as_ints": [int(x) for x in vals]}}

def inp_int(k, val):
    return {"name": k, "arg": {"as_int": int(val)}}

def inp_float(k, val):
    return {"name": k, "arg": {"as_float": float(val)}}

def inp_bool(k, val):
    return {"name": k, "arg": {"as_bool": bool(val)}}

def out_t(name):
    return {"as_tensor": {"name": name}}

def emit(target, node_inputs, node_outputs):
    pt2_nodes.append({
        "target": f"torch.ops.aten.{target}",
        "inputs": node_inputs,
        "outputs": [out_t(o) for o in node_outputs],
    })

pt2_nodes = []
used_weights = set()

def ref_input(nm):
    r = resolve(nm)
    if r in raw_inits:
        ensure_weight(r)
        used_weights.add(r)
    return r

# Skip Shape -> Slice -> Concat helper chain feeding #322 Reshape
skip_outs = {"recognition/Shape.1", "recognition/helper.slice.0", "recognition/Concat.3"}

for idx, (op, ins, outs, attrs) in enumerate(onnx_nodes):
    if op == "Identity":
        alias[outs[0]] = resolve(ins[0])
        continue
    if outs[0] in skip_outs:
        continue

    if op == "Conv":
        x = ref_input(ins[0])
        w = ref_input(ins[1])
        b = ref_input(ins[2]) if len(ins) > 2 and ins[2] else ""
        strides = attrs.get("strides", [1, 1])
        dilations = attrs.get("dilations", [1, 1])
        groups = attrs.get("group", 1)
        pads = attrs.get("pads", [0, 0, 0, 0])
        if attrs.get("auto_pad") == "SAME_UPPER":
            ks = attrs.get("kernel_shape", [1, 1])
            st = attrs.get("strides", [1, 1])
            if ks == [2, 2] and st == [1, 1]:
                padded = f"{outs[0]}__pad"
                emit("constant_pad_nd", [
                    inp_t("self", x),
                    inp_ints("pad", [0, 1, 0, 1]),
                    inp_float("value", 0.0),
                ], [padded])
                x = padded
                ph, pw = 0, 0
            else:
                raise ValueError(f"unsupported SAME_UPPER conv ks={ks} st={st} at {idx}")
        elif len(pads) == 4:
            if pads[0] != pads[2] or pads[1] != pads[3]:
                raise ValueError(f"asymmetric conv pad {pads} at {idx}")
            ph, pw = pads[0], pads[1]
        else:
            ph, pw = pads[0], pads[1]
        emit("convolution", [
            inp_t("input", x),
            inp_t("weight", w),
            inp_opt_t("bias", b),
            inp_ints("stride", strides),
            inp_ints("padding", [ph, pw]),
            inp_ints("dilation", dilations),
            inp_bool("transposed", False),
            inp_ints("output_padding", [0, 0]),
            inp_int("groups", groups),
        ], [outs[0]])

    elif op == "BatchNormalization":
        x = ref_input(ins[0])
        gamma = ref_input(ins[1])
        beta = ref_input(ins[2])
        mean = ref_input(ins[3])
        var = ref_input(ins[4])
        eps = attrs.get("epsilon", 1e-5)
        emit("_native_batch_norm_legit_no_training", [
            inp_t("input", x),
            inp_opt_t("weight", gamma),
            inp_opt_t("bias", beta),
            inp_opt_t("running_mean", mean),
            inp_opt_t("running_var", var),
            inp_float("momentum", 0.1),
            inp_float("eps", eps),
        ], [outs[0], f"{outs[0]}__sm", f"{outs[0]}__sr"])

    elif op == "LayerNormalization":
        x = ref_input(ins[0])
        gamma = ref_input(ins[1])
        beta = ref_input(ins[2])
        eps = attrs.get("epsilon", 1e-5)
        emit("native_layer_norm", [
            inp_t("input", x),
            inp_ints("normalized_shape", raw_inits[resolve(ins[1])]["dims"]),
            inp_opt_t("weight", gamma),
            inp_opt_t("bias", beta),
            inp_float("eps", eps),
        ], [outs[0], f"{outs[0]}__m", f"{outs[0]}__r"])

    elif op == "MaxPool":
        x = ref_input(ins[0])
        ks = attrs.get("kernel_shape", [2, 2])
        st = attrs.get("strides", ks)
        if attrs.get("auto_pad") == "SAME_UPPER":
            # k=[2,2], s=[1,1] -> pad right=1, bottom=1 with -3.4e38
            padded = f"{outs[0]}__pad"
            emit("constant_pad_nd", [
                inp_t("self", x),
                inp_ints("pad", [0, 1, 0, 1]),
                inp_float("value", -3.4e38),
            ], [padded])
            x = padded
            ph, pw = 0, 0
        else:
            pads = attrs.get("pads", [0, 0, 0, 0])
            ph, pw = pads[0], pads[1]
        emit("max_pool2d_with_indices", [
            inp_t("self", x),
            inp_ints("kernel_size", ks),
            inp_ints("stride", st),
            inp_ints("padding", [ph, pw]),
        ], [outs[0], f"{outs[0]}__idx"])

    elif op == "AveragePool":
        x = ref_input(ins[0])
        ks = attrs.get("kernel_shape", [2, 2])
        st = attrs.get("strides", ks)
        pads = attrs.get("pads", [0, 0, 0, 0])
        emit("avg_pool2d", [
            inp_t("self", x),
            inp_ints("kernel_size", ks),
            inp_ints("stride", st),
            inp_ints("padding", [pads[0], pads[1]]),
        ], [outs[0]])

    elif op in ("Relu", "Sigmoid", "HardSigmoid", "Erf", "Sqrt"):
        name_map = {
            "Relu": "relu",
            "Sigmoid": "sigmoid",
            "HardSigmoid": "hardsigmoid",
            "Erf": "erf",
            "Sqrt": "sqrt",
        }
        emit(name_map[op], [inp_t("self", ref_input(ins[0]))], [outs[0]])

    elif op in ("Add", "Sub", "Mul", "Div"):
        name_map = {"Add": "add.Tensor", "Sub": "sub.Tensor", "Mul": "mul.Tensor", "Div": "div.Tensor"}
        a, b = ref_input(ins[0]), ref_input(ins[1])
        emit(name_map[op], [inp_t("self", a), inp_t("other", b)], [outs[0]])

    elif op == "MatMul":
        a, b = ref_input(ins[0]), ref_input(ins[1])
        emit("matmul", [inp_t("self", a), inp_t("other", b)], [outs[0]])

    elif op == "Softmax":
        emit("_softmax", [
            inp_t("self", ref_input(ins[0])),
            inp_int("dim", attrs.get("axis", -1)),
            inp_bool("half_to_float", False),
        ], [outs[0]])

    elif op == "ReduceMean":
        axes = attrs.get("axes", [])
        if not axes and len(ins) > 1:
            axes = raw_inits[resolve(ins[1])]["ints"]
        kd = bool(attrs.get("keepdims", 1))
        emit("mean.dim", [
            inp_t("self", ref_input(ins[0])),
            inp_ints("dim", axes),
            inp_bool("keepdim", kd),
        ], [outs[0]])

    elif op == "ReduceSum":
        axes = attrs.get("axes", [])
        if not axes and len(ins) > 1:
            axes = raw_inits[resolve(ins[1])]["ints"]
        kd = bool(attrs.get("keepdims", 1))
        emit("sum.dim_IntList", [
            inp_t("self", ref_input(ins[0])),
            inp_ints("dim", axes),
            inp_bool("keepdim", kd),
        ], [outs[0]])

    elif op == "Concat":
        axis = attrs.get("axis", 0)
        ts = [{"name": ref_input(nm)} for nm in ins]
        emit("cat", [
            {"name": "tensors", "arg": {"as_tensors": ts}},
            inp_int("dim", axis),
        ], [outs[0]])

    elif op == "Transpose":
        perm = attrs.get("perm", [])
        emit("permute", [
            inp_t("self", ref_input(ins[0])),
            inp_ints("dims", perm),
        ], [outs[0]])

    elif op == "Reshape":
        x = ref_input(ins[0])
        shape_nm = resolve(ins[1])
        if shape_nm == "recognition/Concat.3":
            # Static fold of [N, C, H, W] -> [N, C, H*W]
            sz = [1, 120, -1]
        else:
            sz = [1 if d == 0 else int(d) for d in raw_inits[shape_nm]["ints"]]
        emit("view", [inp_t("self", x), inp_ints("size", sz)], [outs[0]])

    elif op == "Slice":
        x = ref_input(ins[0])
        starts = raw_inits[resolve(ins[1])]["ints"]
        ends = raw_inits[resolve(ins[2])]["ints"]
        axes = raw_inits[resolve(ins[3])]["ints"] if len(ins) > 3 else [0]
        steps = raw_inits[resolve(ins[4])]["ints"] if len(ins) > 4 else [1] * len(axes)
        cur = x
        for si in range(len(axes)):
            o = outs[0] if si == len(axes) - 1 else f"{outs[0]}__s{si}"
            emit("slice.Tensor", [
                inp_t("self", cur),
                inp_int("dim", axes[si]),
                inp_int("start", starts[si]),
                inp_int("end", ends[si]),
                inp_int("step", steps[si]),
            ], [o])
            cur = o

    elif op == "Squeeze":
        x = ref_input(ins[0])
        axes = raw_inits[resolve(ins[1])]["ints"] if len(ins) > 1 else attrs.get("axes", [0])
        if len(axes) == 1:
            emit("squeeze.dim", [inp_t("self", x), inp_int("dim", axes[0])], [outs[0]])
        else:
            emit("squeeze.dims", [inp_t("self", x), inp_ints("dim", axes)], [outs[0]])

    else:
        raise ValueError(f"unhandled op {op} at node #{idx}")

# Build input_specs: weights first, then user input
input_specs = []
for wname in sorted(used_weights):
    input_specs.append({"parameter": {"arg": {"name": wname}, "parameter_name": wname}})
for inp_name in inputs:
    input_specs.append({"user_input": {"arg": {"as_tensor": {"name": inp_name}}}})

output_specs = [{"user_output": {"arg": {"as_tensor": {"name": resolve(o)}}}} for o in outputs]

model_json = {
    "graph_module": {
        "signature": {
            "input_specs": input_specs,
            "output_specs": output_specs,
        },
        "graph": {
            "nodes": pt2_nodes,
        },
    }
}

os.makedirs(os.path.dirname(OUT_PT2) or ".", exist_ok=True)
with zipfile.ZipFile(OUT_PT2, "w", compression=zipfile.ZIP_STORED) as zf:
    zf.writestr("m/archive_format", "pt2")
    zf.writestr("m/archive_version", "0")
    zf.writestr("m/byteorder", "little")
    zf.writestr("m/models/model_weights_config.json", json.dumps({"config": weight_cfg}))
    zf.writestr("m/models/model.json", json.dumps(model_json))
    for p, raw in weight_blobs.items():
        zf.writestr(f"m/data/weights/{p}", raw)

print(f"OK: {OUT_PT2} ({os.path.getsize(OUT_PT2)} bytes), nodes={len(pt2_nodes)}, weights={len(used_weights)}")
