"""bt-optimize, Unreal -> WASM pass: survey a level for the web, or tune a duplicate of it.

Run inside the Unreal Editor (headless) with the Python plugin:

  UnrealEditor-Cmd <abs>/Project.uproject -run=pythonscript \\
      -script="<abs>/optimize_level.py survey --level /Game/Maps/Lvl_Test01 --report <abs>/survey.json" \\
      -EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities -unattended -nosplash -nullrhi

  ... -script="<abs>/optimize_level.py tune --level /Game/Maps/Lvl_Test01 --report <abs>/tune.json [--dry-run]"

survey  Reads one level and writes JSON: actors by class; every static mesh with its triangles, LOD count, Nanite flag
        and how many times it is placed; repeated groups (same mesh and materials); movable versus static; lights and
        shadow casters; textures the level references with their sizes; the project's renderer settings the web tiers
        do not run (Nanite, virtual shadow maps, Lumen, ray tracing) and the web-only settings it already carries
        (Platforms/Wasm/Config, with the comment above each line as its reason). Nothing is saved.

tune    Rebuilds <Level>_Optimized from the source on every run (the source is never opened for writing) and, in the copy:
        repeated static mesh actors become one instanced static mesh component per group; movable static mesh actors
        nothing moves become Static; small props stop casting shadows; dense meshes with no LODs get generated LODs on
        copies of the meshes (the shared mesh asset is never changed). Every change and everything left alone is listed
        with its reason. Project-wide settings are only proposed. Other levels and chunk labels are hashed before and
        after to prove they did not change.

Every line this script logs starts with BTOPT, and the last one is "BTOPT DONE ok" or "BTOPT DONE failed: <reason>".
"""
import argparse
import datetime
import fnmatch
import hashlib
import json
import os
import re
import shlex
import sys

import unreal

TOOL_NAME = "bt-optimize-unreal"
CENTIMETRES_PER_METRE = 100.0

DEFAULT_INSTANCE_FROM = 4          # copies of one mesh and material set before they become one instanced component
DEFAULT_SMALL_PROP_CM = 50.0       # largest side below this stops casting shadows
DEFAULT_LOD_FROM_TRIANGLES = 2000  # meshes with at least this many triangles and one LOD get generated LODs
GENERATED_LOD_COUNT = 3            # LOD0 plus two reductions
GENERATED_LOD_SCREEN_SIZES = [1.0, 0.4, 0.15]
GENERATED_LOD_TRIANGLE_SHARES = [1.0, 0.5, 0.25]
TEXTURE_ROWS = 25                  # largest textures listed in the survey
MAX_DEPENDENCY_PACKAGES = 20000    # stops the texture walk on a huge project
SAMPLE_LABELS = 5                  # actor labels listed per repeated group

# Renderer settings the web tiers do not run (SupportMatrix.md, Performance.md), read from the project's ini files
WEB_UNSUPPORTED_SETTINGS = {
    "r.Nanite.ProjectEnabled": "Nanite is not supported on the web tiers: meshes render their fallback",
    "r.Shadow.Virtual.Enable": "Virtual shadow maps need Nanite: the web renders cascaded shadow maps whatever this says",
    "r.DynamicGlobalIlluminationMethod": "1 = Lumen GI: the web's mobile tiers (forward, deferred) do not run Lumen",
    "r.ReflectionMethod": "1 = Lumen reflections: not run by the web's mobile tiers",
    "r.RayTracing": "Hardware ray tracing is not supported on the web",
    "r.GenerateMeshDistanceFields": "Distance fields feed Lumen and distance-field shadows, which the mobile tiers do not use: they add cook size",
    "r.AllowStaticLighting": "Static lighting off means every light is dynamic on the web too",
}
INI_FILES = ["Config/DefaultEngine.ini", "Config/DefaultGame.ini", "Platforms/Wasm/Config/WasmEngine.ini",
             "Platforms/Wasm/Config/WasmGame.ini", "Config/Wasm/WasmEngine.ini"]
WEB_INI_PREFIXES = ("Platforms/Wasm/", "Config/Wasm/")

asset_registry = unreal.AssetRegistryHelpers.get_asset_registry()
editor_assets = unreal.EditorAssetLibrary
level_editor = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
actor_editor = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)


def log_line(message):
    """Writes one progress line the run's log can be searched for."""
    unreal.log(f"BTOPT {message}")


# ---------------------------------------------------------------------------------------------------------------- paths

def project_directory():
    """The absolute project folder (holds the .uproject)."""
    return os.path.normpath(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir()))


def package_file(package_path):
    """The .umap or .uasset file of a /Game package, or None when it has none on disk."""
    if not package_path.startswith("/Game/"):
        return None
    content = os.path.normpath(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_content_dir()))
    stem = os.path.join(content, package_path[len("/Game/"):])
    for extension in (".umap", ".uasset"):
        if os.path.isfile(stem + extension):
            return stem + extension
    return None


def file_hash(path):
    """SHA-256 of a file, or None when it does not exist."""
    if path is None or not os.path.isfile(path):
        return None
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def protected_files(level_path, output_path):
    """Every level and chunk label of the project except the working copy, with its hash: tune proves none changed."""
    content = os.path.normpath(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_content_dir()))
    output_file = package_file(output_path)
    found = []
    for folder, _subfolders, files in os.walk(content):
        if "__ExternalActors__" in folder or "__ExternalObjects__" in folder:
            continue
        for name in files:
            path = os.path.join(folder, name)
            is_level = name.endswith(".umap")
            is_label = name.endswith(".uasset") and (name.startswith("PAL_") or os.sep + "Chunks" + os.sep in path)
            if (is_level or is_label) and path != output_file:
                found.append({"file": os.path.relpath(path, project_directory()), "sha256": file_hash(path)})
    return sorted(found, key=lambda entry: entry["file"])


# ----------------------------------------------------------------------------------------------------------- level load

def load_level(level_path):
    """Opens a level in the editor (read only unless saved later) and loads every World Partition actor in it."""
    if not editor_assets.does_asset_exist(level_path):
        raise RuntimeError(f"no level {level_path}")
    if not level_editor.load_level(level_path):
        raise RuntimeError(f"could not open {level_path}")
    try:
        result = unreal.WorldPartitionBlueprintLibrary.get_actor_descs()
    except Exception:  # an engine without the library
        result = None
    parts = result if isinstance(result, tuple) else (result,)
    descs = next((part for part in parts if part is not None and not isinstance(part, bool)), None)
    if not descs:
        return {"worldPartition": False, "actorDescs": 0}
    guids = [desc.guid for desc in descs]
    unreal.WorldPartitionBlueprintLibrary.load_actors(guids)
    return {"worldPartition": True, "actorDescs": len(guids)}


# -------------------------------------------------------------------------------------------------------------- reading

def object_path(asset):
    """The asset's package path (/Game/... or /Engine/...), or None."""
    return asset.get_path_name().split(".")[0] if asset else None


def component_materials(component):
    """The material on every slot of a mesh component (override or the mesh's own), as paths."""
    return [object_path(component.get_material(index)) for index in range(component.get_num_materials())]


def mobility_name(component):
    """'Static', 'Stationary' or 'Movable'."""
    return component.get_editor_property("mobility").name.title()


def bounds_size_cm(component):
    """The component's world bounding box size in centimetres, largest side last."""
    minimum, maximum = component.get_local_bounds()
    scale = component.get_world_scale()
    return sorted([abs((maximum.x - minimum.x) * scale.x), abs((maximum.y - minimum.y) * scale.y), abs((maximum.z - minimum.z) * scale.z)])


def mesh_triangles(mesh, lod_index=0):
    """Triangles of one LOD of a static mesh (0 when the render data is not built)."""
    try:
        return int(mesh.get_num_triangles(lod_index))
    except Exception:
        return 0


def mesh_info(mesh):
    """Triangles, LOD count and the Nanite flag of a static mesh."""
    nanite = False
    try:
        nanite = bool(mesh.get_editor_property("nanite_settings").get_editor_property("enabled"))
    except Exception:
        nanite = False
    return {
        "path": object_path(mesh),
        "triangles": mesh_triangles(mesh),
        "lods": int(mesh.get_num_lods()),
        "nanite": nanite,
        "engineContent": not object_path(mesh).startswith("/Game/"),
    }


def actor_moves(actor, component):
    """Why an actor may move at run time, or None: physics, movement components, attachment or a Blueprint class."""
    if component.is_simulating_physics():
        return "simulates physics"
    for movement_class in (unreal.MovementComponent, unreal.RotatingMovementComponent):
        if actor.get_components_by_class(movement_class):
            return "has a movement component"
    if actor.get_attach_parent_actor() is not None:
        return "is attached to another actor"
    if actor.get_class() != unreal.StaticMeshActor.static_class():
        return f"is a {actor.get_class().get_name()} (its own logic may move it)"
    return None


def matches_any(label, patterns):
    """True when an actor label matches one of the --exclude names or Prefix* patterns."""
    return any(fnmatch.fnmatchcase(label, pattern) for pattern in patterns)


def read_level(exclude):
    """Collects the loaded level's actors, mesh components and lights into plain dictionaries."""
    actors = actor_editor.get_all_level_actors()
    classes = {}
    placements = []
    lights = []
    meshes = {}
    for actor in actors:
        class_name = actor.get_class().get_name()
        classes[class_name] = classes.get(class_name, 0) + 1
        for light in actor.get_components_by_class(unreal.LightComponentBase):
            lights.append({
                "actor": actor.get_actor_label(), "class": light.get_class().get_name(), "mobility": mobility_name(light),
                "castShadows": bool(light.get_editor_property("cast_shadows")), "intensity": float(light.get_editor_property("intensity")),
            })
        for component in actor.get_components_by_class(unreal.StaticMeshComponent):
            mesh = component.get_editor_property("static_mesh")
            if mesh is None:
                continue
            path = object_path(mesh)
            if path not in meshes:
                meshes[path] = dict(mesh_info(mesh), placed=0, instances=0)
            instanced = isinstance(component, unreal.InstancedStaticMeshComponent)
            instance_count = component.get_instance_count() if instanced else 1
            meshes[path]["placed"] += 1
            meshes[path]["instances"] += instance_count
            placements.append({
                "actor": actor.get_actor_label(), "actorClass": class_name, "component": component.get_name(),
                "mesh": path, "materials": component_materials(component), "mobility": mobility_name(component),
                "castShadow": bool(component.get_editor_property("cast_shadow")), "instanced": instanced,
                "instances": instance_count, "sizeCm": [round(value, 1) for value in bounds_size_cm(component)],
                "moves": actor_moves(actor, component), "excluded": matches_any(actor.get_actor_label(), exclude),
                "isPlainStaticMeshActor": class_name == "StaticMeshActor" and len(actor.get_components_by_class(unreal.StaticMeshComponent)) == 1,
            })
    return {"actorCount": len(actors), "classes": classes, "placements": placements, "lights": lights, "meshes": meshes}


def repeated_groups(placements, instance_from):
    """Plain static mesh actors grouped by mesh, materials and shadow flag; groups of instance_from or more copies."""
    groups = {}
    for placement in placements:
        if placement["instanced"] or not placement["isPlainStaticMeshActor"]:
            continue
        key = (placement["mesh"], tuple(placement["materials"]), placement["castShadow"])
        groups.setdefault(key, []).append(placement)
    result = []
    for (mesh, materials, cast_shadow), members in groups.items():
        if len(members) < max(instance_from, 2):
            continue
        result.append({
            "mesh": mesh, "materials": list(materials), "castShadow": cast_shadow, "count": len(members),
            "movable": sum(1 for member in members if member["mobility"] == "Movable"),
            "movers": sum(1 for member in members if member["moves"]),
            "excluded": sum(1 for member in members if member["excluded"]),
            "largestSideCm": max(member["sizeCm"][-1] for member in members),
            "sampleActors": [member["actor"] for member in members[:SAMPLE_LABELS]],
        })
    return sorted(result, key=lambda group: -group["count"])


def level_textures(level_path):
    """Textures the level references (hard references, walked recursively), largest first, from asset registry tags."""
    options = unreal.AssetRegistryDependencyOptions(include_soft_package_references=False, include_hard_package_references=True,
                                                    include_searchable_names=False, include_soft_management_references=False,
                                                    include_hard_management_references=False)
    seen = {level_path}
    queue = [level_path]
    textures = []
    while queue and len(seen) < MAX_DEPENDENCY_PACKAGES:
        package = queue.pop()
        for dependency in asset_registry.get_dependencies(package, options) or []:
            name = str(dependency)
            if name in seen or name.startswith("/Script/"):
                continue
            seen.add(name)
            queue.append(name)
            for asset in asset_registry.get_assets_by_package_name(name):
                if str(asset.asset_class_path.asset_name) not in ("Texture2D", "TextureCube", "Texture2DArray"):
                    continue
                dimensions = str(asset.get_tag_value("Dimensions") or "")
                match = re.match(r"(\d+)x(\d+)", dimensions)
                width, height = (int(match.group(1)), int(match.group(2))) if match else (0, 0)
                textures.append({"path": name, "class": str(asset.asset_class_path.asset_name), "width": width, "height": height})
    textures.sort(key=lambda texture: -(texture["width"] * texture["height"]))
    return {"count": len(textures), "largest": textures[:TEXTURE_ROWS],
            "atLeast2048": sum(1 for texture in textures if max(texture["width"], texture["height"]) >= 2048)}


def read_ini_settings():
    """Renderer and web settings from the project's ini files: every r.* key, with the comment lines above it."""
    settings = []
    for relative in INI_FILES:
        path = os.path.join(project_directory(), relative)
        if not os.path.isfile(path):
            continue
        section = ""
        comments = []
        with open(path, encoding="utf-8", errors="replace") as handle:
            for raw in handle:
                line = raw.strip()
                if line.startswith(";"):
                    comments.append(line.lstrip("; ").strip())
                    continue
                if line.startswith("["):
                    section = line
                    comments = []
                    continue
                key, separator, value = line.partition("=")
                key = key.lstrip("+-.!")
                if separator and (key.startswith("r.") or key.startswith("bTarget") or key in ("TargetedHardwareClass",)):
                    settings.append({"file": relative, "section": section, "key": key, "value": value.strip(),
                                     "reason": " ".join(comments) or None, "webOnly": relative.startswith(WEB_INI_PREFIXES)})
                comments = []
    return settings


def web_unsupported(settings, meshes):
    """The project's settings and meshes the web tiers do not run, each with what the web does instead."""
    findings = []
    for setting in settings:
        note = WEB_UNSUPPORTED_SETTINGS.get(setting["key"])
        if note and setting["value"] not in ("0", "False", "false"):
            findings.append({"setting": setting["key"], "value": setting["value"], "file": setting["file"], "web": note})
    nanite_meshes = [mesh["path"] for mesh in meshes.values() if mesh["nanite"]]
    return {"settings": findings, "naniteMeshes": nanite_meshes}


def proposals_from(settings, unsupported, textures):
    """Project-wide levers, proposed for the owner and never changed by the pass."""
    proposals = [
        {"setting": "Renderer tier", "proposal": "Measure forward and deferred separately (?tier=forward|deferred); keep bTargetMobileDeferredTier only if desktop players benefit",
         "why": "Deferred costs more GPU time per frame (multi-pass on WebGPU); phones always run forward (Performance.md)"},
        {"setting": "Pipeline prewarm lists", "proposal": "Record -WebGPUPipelineRecord runs and merge them with pipeline_list.py into Build/Wasm/PipelinePrewarm",
         "why": "Browsers compile every shader at run time; without a list, draws are skipped after READY and compute pipelines stall (Performance.md)"},
        {"setting": "Texture sets", "proposal": "Cook an ASTC set (-cookflavor=ASTC) only if phones are a target",
         "why": "Phones need ASTC; desktop stays on BC (SupportMatrix.md, web-texture-sets skill)"},
        {"setting": "Device profiles / quality preset", "proposal": "Pin -WebQualityPreset per tier in every measurement and pick the shipped default from measured arms",
         "why": "Harness runs default to Epic; players get a preset from the page's GPU check (web-perf-hillclimb)"},
    ]
    for finding in unsupported["settings"]:
        if finding["setting"] == "r.GenerateMeshDistanceFields":
            proposals.append({"setting": "r.GenerateMeshDistanceFields=False in Platforms/Wasm/Config/WasmEngine.ini",
                              "proposal": "Turn distance fields off for the web build only", "why": finding["web"]})
    if unsupported["naniteMeshes"]:
        proposals.append({"setting": "Nanite meshes", "proposal": "Check each Nanite mesh's fallback triangle count, or give it real LODs",
                          "why": "The web renders the Nanite fallback mesh"})
    if textures["atLeast2048"]:
        proposals.append({"setting": "Texture sizes", "proposal": f"{textures['atLeast2048']} textures are 2048 px or larger: cap them for the web with a device profile LOD bias or a texture group",
                          "why": "Download size and GPU memory"})
    if not any(setting["key"] == "r.AllowOcclusionQueries" for setting in settings):
        proposals.append({"setting": "r.AllowOcclusionQueries", "proposal": "Measure occlusion queries on and off in a diagnostic arm before shipping",
                          "why": "Results arrive frames late on the web; a project may see objects blink (MyProject turned them off for that reason)"})
    return proposals


# --------------------------------------------------------------------------------------------------------------- survey

def survey(args):
    """Reads one level and writes the survey JSON."""
    load = load_level(args.level)
    level = read_level(args.exclude)
    groups = repeated_groups(level["placements"], args.instance_from)
    settings = read_ini_settings()
    unsupported = web_unsupported(settings, level["meshes"])
    textures = level_textures(args.level)
    placements = level["placements"]
    mobility = {"Static": 0, "Stationary": 0, "Movable": 0}
    for placement in placements:
        mobility[placement["mobility"]] = mobility.get(placement["mobility"], 0) + 1
    shadow_casters = [placement for placement in placements if placement["castShadow"]]
    small_casters = [placement for placement in shadow_casters if placement["sizeCm"][-1] < args.small_prop_cm]
    sections = sum(len(placement["materials"]) for placement in placements)
    triangles = sum(level["meshes"][placement["mesh"]]["triangles"] * placement["instances"] for placement in placements)
    report = {
        "tool": TOOL_NAME, "command": "survey", "engineVersion": unreal.SystemLibrary.get_engine_version(),
        "project": {"name": os.path.basename(project_directory()), "directory": project_directory()},
        "level": args.level, "surveyedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "options": {"instanceFrom": args.instance_from, "smallPropCm": args.small_prop_cm, "lodFromTriangles": args.lod_from},
        "worldPartition": load,
        "totals": {
            "actors": level["actorCount"], "meshComponents": len(placements),
            "instancedComponents": sum(1 for placement in placements if placement["instanced"]),
            "instances": sum(placement["instances"] for placement in placements),
            "triangles": triangles, "drawsEstimate": sections, "uniqueMeshes": len(level["meshes"]),
            "repeatedGroups": len(groups), "repeatedActors": sum(group["count"] for group in groups),
            "movable": mobility["Movable"], "static": mobility["Static"], "stationary": mobility["Stationary"],
            "lights": len(level["lights"]), "shadowCastingLights": sum(1 for light in level["lights"] if light["castShadows"]),
            "shadowCasters": len(shadow_casters), "smallShadowCasters": len(small_casters),
            "textures": textures["count"], "naniteMeshes": len(unsupported["naniteMeshes"]),
        },
        "actorsByClass": dict(sorted(level["classes"].items(), key=lambda item: -item[1])),
        "meshes": sorted(level["meshes"].values(), key=lambda mesh: -mesh["instances"]),
        "repeatedGroups": groups,
        "movers": [{"actor": placement["actor"], "reason": placement["moves"]} for placement in placements if placement["moves"]][:50],
        "lights": level["lights"],
        "textures": textures,
        "webUnsupported": unsupported,
        "projectSettings": [setting for setting in settings if not setting["webOnly"]],
        "webSettings": [setting for setting in settings if setting["webOnly"]],
        "proposals": proposals_from(settings, unsupported, textures),
    }
    write_report(args.report, report)
    log_line(f"survey {args.level} actors={level['actorCount']} components={len(placements)} repeated_groups={len(groups)} "
             f"draws_estimate={sections} -> {args.report}")


# ----------------------------------------------------------------------------------------------------------------- tune

def remove_asset(path):
    """Deletes an asset this script made earlier (a working copy, a mesh or material copy). The editor can keep a deleted
    package's file and its in-memory object until exit, so the file is removed and its folder rescanned when it stays."""
    if not editor_assets.does_asset_exist(path):
        return
    editor_assets.delete_asset(path)
    unreal.SystemLibrary.collect_garbage()
    leftover = package_file(path)
    if leftover is not None:
        os.remove(leftover)
    asset_registry.scan_paths_synchronous([path.rsplit("/", 1)[0]], True)


def duplicate_level(source, output):
    """Rebuilds the working copy from the source: the old copy is removed first. The source is only read."""
    if output == source:
        raise RuntimeError("the working copy may never be the source level")
    remove_asset(output)
    if editor_assets.duplicate_asset(source, output) is None:
        raise RuntimeError(f"could not duplicate {source} to {output}")


def add_instanced_component(actor):
    """Adds an InstancedStaticMeshComponent as the root of a fresh actor and returns it."""
    subobjects = unreal.get_engine_subsystem(unreal.SubobjectDataSubsystem)
    handles = subobjects.k2_gather_subobject_data_for_instance(actor)
    params = unreal.AddNewSubobjectParams(parent_handle=handles[0], new_class=unreal.InstancedStaticMeshComponent)
    handle, failure = subobjects.add_new_subobject(params)
    if not failure.is_empty():
        raise RuntimeError(f"could not add an instanced component: {failure}")
    data = unreal.SubobjectDataBlueprintFunctionLibrary.get_data(handle)
    return unreal.SubobjectDataBlueprintFunctionLibrary.get_object(data)


def find_actors(labels):
    """The loaded level's actors by label."""
    wanted = set(labels)
    return [actor for actor in actor_editor.get_all_level_actors() if actor.get_actor_label() in wanted]


def instancing_material(material, folder, copies):
    """A material that compiles for instanced static meshes: the material itself when its base material already has the
    usage, otherwise a copy of its chain (instance copies parented to a base copy with the usage set) in folder.
    The source materials are never changed: other levels keep using them as they are."""
    path = object_path(material)
    if path in copies:
        return copies[path]
    base = material.get_base_material()
    if base is None or base.get_editor_property("used_with_instanced_static_meshes"):
        return material
    copy_path = f"{folder}/{path.split('/')[-1]}"
    remove_asset(copy_path)
    copy = editor_assets.duplicate_asset(path, copy_path)
    if isinstance(copy, unreal.Material):
        copy.set_editor_property("used_with_instanced_static_meshes", True)
        try:
            unreal.MaterialEditingLibrary.recompile_material(copy)
        except RuntimeError as error:
            log_line(f"note {copy_path} saved without compiling ({error}); it compiles at cook")
    else:
        parent = instancing_material(material.get_editor_property("parent"), folder, copies)
        unreal.MaterialEditingLibrary.set_material_instance_parent(copy, parent)
        unreal.MaterialEditingLibrary.update_material_instance(copy)
    editor_assets.save_loaded_asset(copy, only_if_is_dirty=False)
    copies[path] = copy
    return copy


def instance_group(group, small_prop_cm, material_folder, material_copies):
    """Replaces one repeated group's actors with one actor holding an instanced static mesh component."""
    members = find_actors(group["labels"])
    first = members[0].static_mesh_component
    centre = unreal.Vector(0, 0, 0)
    for member in members:
        centre += member.get_actor_location()
    centre = centre * (1.0 / len(members))
    mesh_name = group["mesh"].split("/")[-1]
    holder = actor_editor.spawn_actor_from_class(unreal.Actor, centre)
    holder.set_actor_label(f"Instanced_{mesh_name}_{len(members)}")
    component = add_instanced_component(holder)
    component.set_editor_property("mobility", unreal.ComponentMobility.STATIC)
    component.set_static_mesh(first.get_editor_property("static_mesh"))
    # Without the instanced-static-mesh usage the cook leaves the material's instanced shaders out and the copies draw grey
    for index in range(first.get_num_materials()):
        component.set_material(index, instancing_material(first.get_material(index), material_folder, material_copies))
    cast_shadow = group["castShadow"] and group["largestSideCm"] >= small_prop_cm
    component.set_editor_property("cast_shadow", cast_shadow)
    component.set_collision_profile_name(first.get_collision_profile_name())
    holder.set_actor_location(centre, False, False)
    transforms = [member.get_actor_transform() for member in members]
    component.add_instances(transforms, False, True)
    for member in members:
        actor_editor.destroy_actor(member)
    return component.get_instance_count(), cast_shadow


def plan_tune(level, args):
    """Decides every change from the copy's contents: groups to instance, actors to make static, shadows to drop, LODs."""
    placements = level["placements"]
    groups = repeated_groups(placements, args.instance_from)
    planned_groups, left_alone = [], []
    for group in groups:
        members = [placement for placement in placements if not placement["instanced"] and placement["isPlainStaticMeshActor"]
                   and placement["mesh"] == group["mesh"] and placement["materials"] == group["materials"] and placement["castShadow"] == group["castShadow"]]
        eligible = [member for member in members if not member["moves"] and not member["excluded"]]
        if len(eligible) < args.instance_from:
            left_alone.append({"target": group["mesh"], "why": f"only {len(eligible)} copies nothing moves and --exclude leaves (needs {args.instance_from})"})
            continue
        planned_groups.append(dict(group, count=len(eligible), labels=[member["actor"] for member in eligible]))
    grouped = {label for group in planned_groups for label in group["labels"]}
    to_static, small_props = [], []
    for placement in placements:
        if placement["actor"] in grouped or placement["excluded"] or placement["instanced"]:
            continue
        if placement["mobility"] == "Movable":
            if placement["moves"]:
                left_alone.append({"target": placement["actor"], "why": f"Movable and {placement['moves']}"})
            elif placement["isPlainStaticMeshActor"]:
                to_static.append(placement["actor"])
        if placement["castShadow"] and placement["sizeCm"][-1] < args.small_prop_cm:
            small_props.append(placement["actor"])
    lods = []
    for mesh in level["meshes"].values():
        if mesh["lods"] > 1:
            continue
        if mesh["nanite"]:
            left_alone.append({"target": mesh["path"], "why": "Nanite mesh: the web renders its fallback; LODs are a proposal"})
        elif mesh["triangles"] < args.lod_from:
            left_alone.append({"target": mesh["path"], "why": f"{mesh['triangles']} triangles, below --lod-from {args.lod_from}: LODs would save nothing"})
        else:
            lods.append(mesh["path"])
    return {"groups": planned_groups, "toStatic": to_static, "smallProps": small_props, "lods": lods, "leftAlone": left_alone}


def apply_static(labels):
    """Sets every listed actor's mesh component to Static."""
    for actor in find_actors(labels):
        actor.static_mesh_component.set_editor_property("mobility", unreal.ComponentMobility.STATIC)


def apply_small_props(labels):
    """Stops the listed actors' mesh components casting shadows."""
    for actor in find_actors(labels):
        actor.static_mesh_component.set_editor_property("cast_shadow", False)


def apply_lods(mesh_paths, output):
    """Copies each dense mesh beside the working copy, generates LODs on the copy and points the copy level at it."""
    folder = output.rsplit("/", 1)[0] + "/" + output.rsplit("/", 1)[1] + "_Meshes"
    copies = {}
    for path in mesh_paths:
        copy_path = f"{folder}/{path.split('/')[-1]}"
        remove_asset(copy_path)
        copy = editor_assets.duplicate_asset(path, copy_path)
        options = unreal.StaticMeshReductionOptions(auto_compute_lod_screen_size=False, reduction_settings=[
            unreal.StaticMeshReductionSettings(percent_triangles=share, screen_size=size)
            for share, size in zip(GENERATED_LOD_TRIANGLE_SHARES, GENERATED_LOD_SCREEN_SIZES)])
        unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem).set_lods_with_notification(copy, options, True)
        editor_assets.save_loaded_asset(copy, only_if_is_dirty=False)
        copies[path] = copy
    for actor in actor_editor.get_all_level_actors():
        for component in actor.get_components_by_class(unreal.StaticMeshComponent):
            mesh = component.get_editor_property("static_mesh")
            if mesh is not None and object_path(mesh) in copies:
                component.set_static_mesh(copies[object_path(mesh)])
    return {path: object_path(copy) for path, copy in copies.items()}


def tune(args):
    """Rebuilds the working copy, plans and applies the changes, saves it and writes the tune JSON."""
    output = args.output or f"{args.level}_Optimized"
    source_file = package_file(args.level)
    protected_before = protected_files(args.level, output)
    source_before = file_hash(source_file)
    if not args.dry_run:
        duplicate_level(args.level, output)
    load_level(args.level if args.dry_run else output)
    level = read_level(args.exclude)
    plan = plan_tune(level, args)
    changes = []
    material_folder = f"{output}_Materials"
    material_copies = {}
    for group in plan["groups"]:
        cast_shadow = group["castShadow"] and group["largestSideCm"] >= args.small_prop_cm
        instances = group["count"]
        if not args.dry_run:
            instances, cast_shadow = instance_group(group, args.small_prop_cm, material_folder, material_copies)
        changes.append({"kind": "instance", "target": group["mesh"], "objects": group["count"], "instances": instances,
                        "materials": group["materials"], "castShadow": cast_shadow,
                        "change": f"{group['count']} StaticMeshActors -> 1 InstancedStaticMeshComponent (Static)",
                        "why": "Separate actors cost one draw each in every pass; one instanced component draws all copies in one draw per section per pass"})
    if material_copies:
        changes.append({"kind": "material", "target": "materials of the instanced groups", "objects": len(material_copies),
                        "copies": {path: object_path(copy) for path, copy in material_copies.items()},
                        "change": f"copies in {material_folder} whose base material has Used with Instanced Static Meshes",
                        "why": "A material compiles instanced shaders only with that usage; without it the cooked game draws the instances with the default material. Copies keep the source materials unchanged for every other level"})
    if plan["toStatic"]:
        if not args.dry_run:
            apply_static(plan["toStatic"])
        changes.append({"kind": "static", "target": "Movable StaticMeshActors nothing moves", "objects": len(plan["toStatic"]),
                        "actors": plan["toStatic"][:50], "change": "Mobility Movable -> Static",
                        "why": "Static primitives keep cached mesh draw commands and shadow depths; Movable ones are re-processed every frame"})
    if plan["smallProps"]:
        if not args.dry_run:
            apply_small_props(plan["smallProps"])
        changes.append({"kind": "shadow", "target": f"props under {args.small_prop_cm} cm", "objects": len(plan["smallProps"]),
                        "actors": plan["smallProps"][:50], "change": "Cast Shadow off",
                        "why": "A few shadow pixels for one more draw in every shadow cascade"})
    if plan["lods"]:
        copies = {} if args.dry_run else apply_lods(plan["lods"], output)
        changes.append({"kind": "lod", "target": "dense meshes with one LOD", "objects": len(plan["lods"]), "meshes": plan["lods"],
                        "copies": copies, "change": f"{GENERATED_LOD_COUNT} generated LODs on copies beside the working copy",
                        "why": "Distant copies draw a fraction of the triangles; the shared source mesh stays unchanged for every other level"})
    if not any(change["kind"] == "shadow" for change in changes):
        plan["leftAlone"].append({"target": "shadow casters", "why": f"no shadow-casting prop is smaller than {args.small_prop_cm} cm"})
    if not args.dry_run:
        if not level_editor.save_current_level():
            raise RuntimeError(f"could not save {output}")
    source_after = file_hash(source_file)
    protected_after = {entry["file"]: entry["sha256"] for entry in protected_files(args.level, output)}
    protected = [dict(entry, unchanged=protected_after.get(entry["file"]) == entry["sha256"]) for entry in protected_before]
    settings = read_ini_settings()
    textures = level_textures(args.level)
    report = {
        "tool": TOOL_NAME, "command": "tune", "dryRun": args.dry_run, "engineVersion": unreal.SystemLibrary.get_engine_version(),
        "project": {"name": os.path.basename(project_directory()), "directory": project_directory()},
        "source": args.level, "output": output, "tunedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "options": {"instanceFrom": args.instance_from, "smallPropCm": args.small_prop_cm, "lodFromTriangles": args.lod_from, "exclude": args.exclude},
        "sourceFile": os.path.relpath(source_file, project_directory()) if source_file else None,
        "sourceHashBefore": source_before, "sourceHashAfter": source_after, "sourceUnchanged": source_before == source_after,
        "protectedFiles": protected, "otherLevelsAndChunkLabelsUnchanged": all(entry["unchanged"] for entry in protected),
        "changes": changes, "leftAlone": plan["leftAlone"],
        "proposals": proposals_from(settings, web_unsupported(settings, level["meshes"]), textures),
        "mapsToCook": f"Package the copy with BuildCookRun -map=<every MapsToCook level>+{output} (the project's MapsToCook and chunk labels stay as they are; the copy lands in chunk 0) and open it with index.html?args={output}",
    }
    write_report(args.report, report)
    if not report["sourceUnchanged"] or not report["otherLevelsAndChunkLabelsUnchanged"]:
        raise RuntimeError("a protected level or chunk label changed during tune")
    log_line(f"tune {args.level} -> {output} changes={len(changes)} source_unchanged={report['sourceUnchanged']} -> {args.report}")


# --------------------------------------------------------------------------------------------------------------- common

def write_report(path, report):
    """Writes a report JSON (UTF-8, indented), creating its folder."""
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
        handle.write("\n")


def parse_arguments():
    """Reads the command from sys.argv (the -script="file args" form) or from BT_OPTIMIZE_UNREAL_ARGS."""
    argv = sys.argv[1:]
    if not argv and os.environ.get("BT_OPTIMIZE_UNREAL_ARGS"):
        argv = shlex.split(os.environ["BT_OPTIMIZE_UNREAL_ARGS"])
    parser = argparse.ArgumentParser(prog="optimize_level.py")
    parser.add_argument("command", choices=["survey", "tune"])
    parser.add_argument("--level", required=True, help="the source level, e.g. /Game/Maps/Lvl_Test01")
    parser.add_argument("--report", required=True, help="absolute path of the JSON report")
    parser.add_argument("--output", help="the working copy (default <level>_Optimized)")
    parser.add_argument("--instance-from", type=int, default=DEFAULT_INSTANCE_FROM)
    parser.add_argument("--small-prop-cm", type=float, default=DEFAULT_SMALL_PROP_CM)
    parser.add_argument("--lod-from", type=int, default=DEFAULT_LOD_FROM_TRIANGLES)
    parser.add_argument("--exclude", default="", help="actor labels or Prefix* patterns never tuned, comma-separated")
    parser.add_argument("--dry-run", action="store_true", help="tune: plan only, on the source opened read only; nothing is saved")
    args = parser.parse_args(argv)
    args.exclude = [pattern for pattern in args.exclude.split(",") if pattern]
    return args


def main():
    """Runs one command and logs the outcome line."""
    args = parse_arguments()
    if args.command == "survey":
        survey(args)
    else:
        tune(args)
    log_line("DONE ok")


try:
    main()
except SystemExit as exit_request:
    if exit_request.code not in (0, None):
        unreal.log_error(f"BTOPT DONE failed: bad arguments ({exit_request.code})")
        raise
except Exception as error:
    unreal.log_error(f"BTOPT DONE failed: {error}")
    raise
