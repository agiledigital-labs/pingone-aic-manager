//! Background writes and undo for the managed-object schema editor.
//!
//! The managed config document has no `_rev` and no object-level patch API.
//! Every write is a read-modify-write of `/openidm/config/managed`, guarded by
//! an object-subtree content snapshot so unrelated schema drift is not
//! overwritten silently.

use serde_json::{Value, json};

use crate::app::event::{AppEvent, ToastKind};
use crate::app::prod_confirm::PendingProdAction;
use crate::app::{App, InputMode};
use crate::config::tenant::TenantTheme;
#[derive(Debug)]
pub enum ProdAction {
    Update(Box<ObjectReplacePlan>),
    RenameObject(Box<RenameObjectRequest>),
    DeleteObject(Box<DeleteObjectRequest>),
    CreateObject(Box<CreateObjectRequest>),
    WriteRelationship(Box<RelationshipWriteRequest>),
    Undo(crate::undo::UndoId),
}
use crate::managed::api::{ConfirmedWrite, WriteAttempt, object_undo_snapshot, write_base_matches};
use crate::managed::screen::Event;
use crate::managed::spec::{
    AddFieldSpec, DefaultChange, DeleteFieldSpec, EnumChange, EnumSpec, EnumValue, FieldEditSpec,
    RenameFieldSpec, ScalarFieldType,
};
use crate::managed::state::{
    AddFieldState, Cardinality, DeleteObjectState, FieldAttr, FieldEditState, LoadState,
    ParsedRelationship, PreviousRelationship, RefProperty, RelationshipSpec, RenameFieldState,
    RenameObjectState, ReverseCardinality, State,
};
use crate::undo::{
    Capability, ConflictCheck, EntryStatus, Sensitivity, UndoEntry, UndoExecutor, UndoId, UndoOp,
};

#[derive(Debug)]
pub struct ObjectReplacePlan {
    pub(crate) tenant_name: String,
    pub(crate) object_name: String,
    pub(crate) previous_object: Value,
    pub(crate) new_object: Value,
    pub(crate) searchable_changed: bool,
    pub(crate) success_message: String,
}

#[derive(Debug)]
pub struct UpdateOutcome {
    pub(crate) object: Value,
    undo_snapshot: crate::Result<Value>,
    pub(crate) searchable_changed: bool,
    pub(crate) success_message: String,
}

#[derive(Debug)]
pub struct UndoOutcome {
    pub(crate) description: String,
    pub(crate) object: Option<(String, Value)>,
    pub(crate) doc: Option<Value>,
    mapping_commands: Result<Vec<String>, String>,
}

#[derive(Debug)]
pub struct DeleteObjectOutcome {
    confirmed: ConfirmedWrite,
    mapping_commands: Result<Vec<String>, String>,
}

#[derive(Debug)]
pub struct RenameObjectRequest {
    pub(crate) tenant_name: String,
    pub(crate) old_name: String,
    pub(crate) new_name: String,
    pub(crate) previous_doc: Value,
}

#[derive(Debug)]
pub struct DeleteObjectRequest {
    pub(crate) tenant_name: String,
    pub(crate) object_name: String,
    pub(crate) previous_doc: Value,
}

#[derive(Debug)]
pub struct CreateObjectRequest {
    pub(crate) tenant_name: String,
    pub(crate) name: String,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) previous_doc: Value,
}

#[derive(Debug)]
pub struct RelationshipWriteRequest {
    pub(crate) tenant_name: String,
    pub(crate) source_object: String,
    pub(crate) spec: RelationshipSpec,
    pub(crate) previous: Option<PreviousRelationship>,
    pub(crate) previous_doc: Value,
}

/// Appends a minimal custom managed object to a whole managed config document.
pub fn create_object_in_doc(
    doc: &Value,
    name: &str,
    title: &str,
    description: &str,
) -> Result<Value, String> {
    let mut created = doc.clone();
    let objects =
        crate::managed::api::objects_mut(&mut created).map_err(|error| error.to_string())?;
    if objects
        .iter()
        .any(|object| object.get("name").and_then(Value::as_str) == Some(name))
    {
        return Err(format!("Managed object '{name}' already exists"));
    }
    let mut schema = serde_json::Map::new();
    schema.insert("type".into(), Value::String("object".into()));
    schema.insert(
        "title".into(),
        Value::String(if title.is_empty() { name } else { title }.into()),
    );
    if !description.is_empty() {
        schema.insert("description".into(), Value::String(description.into()));
    }
    schema.insert("properties".into(), Value::Object(serde_json::Map::new()));
    schema.insert("required".into(), Value::Array(Vec::new()));
    schema.insert("order".into(), Value::Array(Vec::new()));
    objects.push(json!({"name": name, "schema": schema}));
    Ok(created)
}

/// Renames an object identity and every schema relationship path that targets it.
pub fn rename_object_in_doc(doc: &Value, old: &str, new: &str) -> Result<(Value, usize), String> {
    let mut renamed = doc.clone();
    let objects =
        crate::managed::api::objects_mut(&mut renamed).map_err(|error| error.to_string())?;
    if objects
        .iter()
        .any(|object| object.get("name").and_then(Value::as_str) == Some(new))
    {
        return Err(format!("Managed object '{new}' already exists"));
    }
    let Some(source) = objects
        .iter_mut()
        .find(|object| object.get("name").and_then(Value::as_str) == Some(old))
    else {
        return Err(format!("No managed object named '{old}'"));
    };
    let Some(map) = source.as_object_mut() else {
        return Err(format!("Managed object '{old}' is malformed"));
    };
    map.insert("name".into(), Value::String(new.into()));
    let old_path = format!("managed/{old}");
    let new_path = format!("managed/{new}");
    let mut count = 0;
    for object in objects {
        let Some(properties) = object
            .pointer_mut("/schema/properties")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        for property in properties.values_mut() {
            rewrite_relationship_paths(
                property.get_mut("resourceCollection"),
                &old_path,
                &new_path,
                &mut count,
            );
            rewrite_relationship_paths(
                property.pointer_mut("/items/resourceCollection"),
                &old_path,
                &new_path,
                &mut count,
            );
        }
    }
    Ok((renamed, count))
}

fn rewrite_relationship_paths(
    collection: Option<&mut Value>,
    old_path: &str,
    new_path: &str,
    count: &mut usize,
) {
    let Some(entries) = collection.and_then(Value::as_array_mut) else {
        return;
    };
    for entry in entries {
        if entry.get("path").and_then(Value::as_str) == Some(old_path)
            && let Some(path) = entry.get_mut("path")
        {
            *path = Value::String(new_path.into());
            *count += 1;
        }
    }
}

/// Returns every remaining object property whose relationship targets `name`.
fn relationship_properties_targeting(objects: &[Value], name: &str) -> Vec<(String, String)> {
    let target_path = format!("managed/{name}");
    let mut matches = Vec::new();
    for object in objects {
        let Some(object_name) = object.get("name").and_then(Value::as_str) else {
            continue;
        };
        if object_name == name {
            continue;
        }
        let Some(properties) = object
            .pointer("/schema/properties")
            .and_then(Value::as_object)
        else {
            continue;
        };
        for (key, property) in properties {
            if relationship_targets_path(property, &target_path) {
                matches.push((object_name.to_string(), key.clone()));
            }
        }
    }
    matches
}

fn relationship_targets_path(property: &Value, target_path: &str) -> bool {
    [
        property.get("resourceCollection"),
        property.pointer("/items/resourceCollection"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_array)
    .flatten()
    .any(|entry| entry.get("path").and_then(Value::as_str) == Some(target_path))
}

/// A relationship property on another object that targets one being deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inbound {
    pub object: String,
    pub key: String,
    /// The deleted object is its only target, so the property goes. Otherwise
    /// only that target is dropped and the property keeps the rest — removing
    /// the whole property took its links to every other target with it
    /// (Astra round 4).
    pub removed: bool,
}

impl Inbound {
    pub fn describe(&self, deleted: &str) -> String {
        if self.removed {
            format!("{}.{} (removed)", self.object, self.key)
        } else {
            format!(
                "{}.{} (drops managed/{deleted}; keeps its other targets)",
                self.object, self.key
            )
        }
    }
}

/// Reports what deleting `name` does to relationship properties targeting it.
pub fn inbound_relationships(doc: &Value, name: &str) -> Vec<Inbound> {
    let Ok(objects) = crate::managed::api::objects(doc) else {
        return Vec::new();
    };
    let target_path = format!("managed/{name}");
    relationship_properties_targeting(objects, name)
        .into_iter()
        .map(|(object, key)| {
            let removed = objects
                .iter()
                .find(|o| o.get("name").and_then(Value::as_str) == Some(object.as_str()))
                .and_then(|o| o.pointer("/schema/properties")?.get(&key))
                .is_none_or(|property| {
                    relationship_targets(property)
                        .iter()
                        .all(|path| *path == target_path)
                });
            Inbound {
                object,
                key,
                removed,
            }
        })
        .collect()
}

/// Removes an object, drops it from every relationship that targets it, and
/// removes those relationships it was the only target of.
///
/// The managed-config API does not reconcile `schema.order` or `schema.required`,
/// so this transform prunes both lists whenever it removes a property.
pub fn delete_object_in_doc(doc: &Value, name: &str) -> Result<(Value, Vec<Inbound>), String> {
    let inbound = inbound_relationships(doc, name);
    // A property the delete removes outright goes through the same capability
    // check `relationship delete` applies; a standard field is not this verb's
    // to drop either (Sol round 6).
    for effect in inbound.iter().filter(|effect| effect.removed) {
        let Ok(object_def) = crate::managed::api::object_named(doc, &effect.object) else {
            continue;
        };
        if let Some(property) = object_def
            .pointer("/schema/properties")
            .and_then(|properties| properties.get(&effect.key))
        {
            ensure_deletable(object_def, &effect.object, &effect.key, property).map_err(
                |error| {
                    format!("refusing to delete '{name}': {error}, and it targets only '{name}'")
                },
            )?;
        }
    }
    let target_path = format!("managed/{name}");
    let mut deleted = doc.clone();
    let objects =
        crate::managed::api::objects_mut(&mut deleted).map_err(|error| error.to_string())?;
    let Some(index) = objects
        .iter()
        .position(|object| object.get("name").and_then(Value::as_str) == Some(name))
    else {
        return Err(format!("No managed object named '{name}'"));
    };
    objects.remove(index);
    for effect in &inbound {
        let Some(object) = objects
            .iter_mut()
            .find(|object| object.get("name").and_then(Value::as_str) == Some(&effect.object))
        else {
            continue;
        };
        if !effect.removed {
            if let Some(property) = object
                .pointer_mut("/schema/properties")
                .and_then(|properties| properties.get_mut(&effect.key))
            {
                let node = if property.get("items").is_some() {
                    &mut property["items"]
                } else {
                    property
                };
                if let Some(entries) = node
                    .get_mut("resourceCollection")
                    .and_then(Value::as_array_mut)
                {
                    entries.retain(|entry| {
                        entry.get("path").and_then(Value::as_str) != Some(&target_path)
                    });
                }
            }
            continue;
        }
        if let Some(properties) = object
            .pointer_mut("/schema/properties")
            .and_then(Value::as_object_mut)
        {
            properties.remove(&effect.key);
        }
        for list_path in ["/schema/order", "/schema/required"] {
            if let Some(entries) = object.pointer_mut(list_path).and_then(Value::as_array_mut) {
                entries.retain(|entry| entry.as_str() != Some(effect.key.as_str()));
            }
        }
    }
    Ok((deleted, inbound))
}

// ── Relationship document transforms ─────────────────────────────────────

fn build_relationship_node(
    target: &str,
    reverse_key: Option<&str>,
    validate: bool,
    ref_properties: &[RefProperty],
) -> Value {
    let mut ref_properties_map = serde_json::Map::new();
    ref_properties_map.insert("_id".into(), json!({"type": "string"}));
    for property in ref_properties {
        ref_properties_map.insert(
            property.name.clone(),
            json!({
                "type": property.kind.label(),
                "label": property.label,
                "propName": property.name,
            }),
        );
    }

    let mut node = serde_json::Map::new();
    node.insert("type".into(), Value::String("relationship".into()));
    node.insert("validate".into(), Value::Bool(validate));
    node.insert(
        "reverseRelationship".into(),
        Value::Bool(reverse_key.is_some()),
    );
    if let Some(reverse_key) = reverse_key {
        node.insert(
            "reversePropertyName".into(),
            Value::String(reverse_key.into()),
        );
    }
    node.insert(
        "resourceCollection".into(),
        json!([{
            "path": format!("managed/{target}"),
            "label": target,
            // Not cosmetic, despite `config/managed` accepting the entry without
            // it: the admin console reads `query.fields` while rendering a
            // relationship, and a resource collection that lacks `query` breaks
            // every console page that shows the property (verified 2026-08-04).
            "query": {"fields": [], "queryFilter": "true", "sortKeys": []},
        }]),
    );
    node.insert(
        "properties".into(),
        json!({
            "_ref": {"type": "string"},
            "_refProperties": {"type": "object", "properties": ref_properties_map},
        }),
    );
    Value::Object(node)
}

fn wrap_with_attrs(
    mut node: Value,
    cardinality: Cardinality,
    title: &str,
    description: &str,
    searchable: bool,
    viewable: bool,
    user_editable: bool,
) -> Value {
    let mut attrs = serde_json::Map::new();
    if !title.is_empty() {
        attrs.insert("title".into(), Value::String(title.into()));
    }
    if !description.is_empty() {
        attrs.insert("description".into(), Value::String(description.into()));
    }
    attrs.insert("searchable".into(), Value::Bool(searchable));
    attrs.insert("viewable".into(), Value::Bool(viewable));
    attrs.insert("userEditable".into(), Value::Bool(user_editable));
    attrs.insert("returnByDefault".into(), Value::Bool(false));

    match cardinality {
        Cardinality::One => {
            let map = node
                .as_object_mut()
                .expect("relationship node builder always returns an object");
            map.extend(attrs);
            node
        }
        Cardinality::Many => {
            let mut property = serde_json::Map::new();
            property.insert("type".into(), Value::String("array".into()));
            property.extend(attrs);
            property.insert("items".into(), node);
            Value::Object(property)
        }
    }
}

fn wrap_relationship_property(node: Value, forward: Cardinality, spec: &RelationshipSpec) -> Value {
    wrap_with_attrs(
        node,
        forward,
        &spec.title,
        &spec.description,
        spec.searchable,
        spec.viewable,
        spec.user_editable,
    )
}

fn source_property(spec: &RelationshipSpec) -> Value {
    let reverse_key =
        (spec.reverse != ReverseCardinality::None).then_some(spec.reverse_key.as_str());
    wrap_relationship_property(
        build_relationship_node(
            &spec.target_object,
            reverse_key,
            spec.validate,
            &spec.ref_properties,
        ),
        spec.forward,
        spec,
    )
}

fn reverse_property(spec: &RelationshipSpec) -> Option<Value> {
    let cardinality = match spec.reverse {
        // `Dangling` re-writes the source's claim (see `source_property`) but
        // owns no property on the target, so there is nothing to build here.
        ReverseCardinality::None | ReverseCardinality::Dangling => return None,
        ReverseCardinality::One => Cardinality::One,
        ReverseCardinality::Many => Cardinality::Many,
    };
    Some(wrap_with_attrs(
        build_relationship_node(&spec.source_object, Some(&spec.key), false, &[]),
        cardinality,
        &spec.reverse_key,
        "",
        false,
        true,
        true,
    ))
}

// ── Carrying what the relationship form does not model ───────────────────
//
// These lists are what says which keys the form owns. A key the builder
// writes only *sometimes* — `title` when it is non-empty, `reversePropertyName`
// when there is a reverse — has to be listed, or clearing it in the form would
// restore the stored value instead of removing it.

/// Keys `wrap_with_attrs` writes on the outer property.
const ATTRIBUTE_KEYS: [&str; 6] = [
    "title",
    "description",
    "searchable",
    "viewable",
    "userEditable",
    "returnByDefault",
];

/// Keys the has-many array wrapper owns.
const WRAPPER_KEYS: [&str; 2] = ["type", "items"];

/// Keys that belong to the managed property rather than to the relationship
/// node, even when the property *is* the node — so a flip to has-many carries
/// them out to the array wrapper rather than into `items`. `policies` is a
/// constraint on the property, sitting where `title` and `searchable` sit; it
/// is not part of the node's shape.
const SCHEMA_PROPERTY_KEYS: [&str; 1] = ["policies"];

/// Keys `build_relationship_node` writes on the relationship node.
const NODE_KEYS: [&str; 6] = [
    "type",
    "validate",
    "reverseRelationship",
    "reversePropertyName",
    "resourceCollection",
    "properties",
];

fn is_many(property: &Value) -> bool {
    property.get("type").and_then(Value::as_str) == Some("array")
}

/// The relationship node inside a property: the property itself for has-one,
/// its `items` for has-many (`docs/api/10-managed-objects.md`).
fn relationship_node(property: &Value) -> Option<&Value> {
    if is_many(property) {
        property.get("items")
    } else {
        Some(property)
    }
}

fn relationship_node_mut(property: &mut Value) -> Option<&mut Value> {
    if is_many(property) {
        property.get_mut("items")
    } else {
        Some(property)
    }
}

/// Copies the keys of `from` that `into` neither carries nor models.
fn carry_extras(from: &Value, into: &mut Value, modelled: impl Fn(&str) -> bool) {
    let Some(from) = from.as_object() else {
        return;
    };
    let Some(into) = into.as_object_mut() else {
        return;
    };
    for (key, value) in from {
        if modelled(key) || into.contains_key(key) {
            continue;
        }
        into.insert(key.clone(), value.clone());
    }
}

/// Restores what the rebuilt property does not model from the property the edit
/// started from.
///
/// [`source_property`] and [`reverse_property`] reconstruct a relationship out
/// of the form's typed fields, so any key neither the form nor the builder
/// knows about — `policies`, the console's cosmetics, whatever a later AIC
/// release adds — is absent from the rebuild and would be dropped by an
/// otherwise untouched save. Keys the builder *does* model stay as it wrote
/// them, so clearing a title still clears it and dropping a reverse still
/// removes `reversePropertyName`.
///
/// `repointed_from` is the resource-collection path this edit is moving away
/// from, if any. Every other entry the rebuild does not mention is kept: the
/// form models one target, so collapsing a collection that names several (an
/// `internal/role` alongside a `managed/` one) is not a change the operator
/// asked for.
fn carry_unmodelled(old: &Value, rebuilt: &mut Value, repointed_from: Option<&str>) {
    let old_is_many = is_many(old);
    // The node first: when the rebuild is has-one the outer property and the
    // node are one object, and the node's own value is the one that belongs
    // there. A has-one *source* is likewise the relationship node itself, so
    // its extras follow the node through a flip to has-many — apart from
    // `SCHEMA_PROPERTY_KEYS`, which belong to the property either way.
    if let (Some(old_node), Some(node)) = (relationship_node(old), relationship_node_mut(rebuilt)) {
        carry_extras(old_node, node, |key| {
            NODE_KEYS.contains(&key)
                || (!old_is_many
                    && (ATTRIBUTE_KEYS.contains(&key)
                        || WRAPPER_KEYS.contains(&key)
                        || SCHEMA_PROPERTY_KEYS.contains(&key)))
        });
        carry_resource_collection(old_node, node, repointed_from);
        carry_ref_properties(old_node, node);
    }
    carry_extras(old, rebuilt, |key| {
        ATTRIBUTE_KEYS.contains(&key)
            || WRAPPER_KEYS.contains(&key)
            || (!old_is_many && !SCHEMA_PROPERTY_KEYS.contains(&key))
    });
}

fn keep_key(from: &Value, into: &mut Value, key: &str) {
    let Some(into) = into.as_object_mut() else {
        return;
    };
    match from.get(key) {
        Some(value) => {
            into.insert(key.to_string(), value.clone());
        }
        None => {
            into.remove(key);
        }
    }
}

/// Keeps an unchanged reverse end's own attributes ([`ATTRIBUTE_KEYS`] and
/// the node's `validate`) exactly as the tenant has them, absent keys
/// included. The relationship form collects these for the source end only, so
/// without this a save rewrote the reverse with `wrap_with_attrs`' defaults
/// (`searchable: false`, `userEditable: true`, `validate: false`), whatever
/// the tenant held. Called only when the reverse keeps its object, key and
/// cardinality.
fn keep_reverse_attributes(old: &Value, rebuilt: &mut Value) {
    for key in ATTRIBUTE_KEYS {
        keep_key(old, rebuilt, key);
    }
    if let (Some(old_node), Some(node)) = (relationship_node(old), relationship_node_mut(rebuilt)) {
        keep_key(old_node, node, "validate");
    }
}

/// Keeps the resource collection the tenant has rather than the one the builder
/// would invent.
///
/// `label` and `query` are the builder's defaults for an entry it is creating,
/// not values the form collected, and the console writes
/// `id`/`notify`/`notifySelf`/`propName` besides. So an entry still pointing
/// where an old entry pointed is kept whole and the rebuild fills only the keys
/// it lacks — which is how a collection missing the console's `query` still
/// gains one.
fn carry_resource_collection(old_node: &Value, node: &mut Value, repointed_from: Option<&str>) {
    let Some(old_entries) = old_node.get("resourceCollection").and_then(Value::as_array) else {
        return;
    };
    let Some(entries) = node
        .get_mut("resourceCollection")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for entry in entries.iter_mut() {
        let Some(path) = entry
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            continue;
        };
        let Some(old_entry) = old_entries
            .iter()
            .find(|old| old.get("path").and_then(Value::as_str) == Some(path.as_str()))
        else {
            continue;
        };
        let mut kept = old_entry.clone();
        carry_extras(entry, &mut kept, |_| false);
        *entry = kept;
    }
    for old_entry in old_entries {
        let path = old_entry.get("path").and_then(Value::as_str);
        if path.is_none() || path == repointed_from {
            continue;
        }
        if entries
            .iter()
            .any(|entry| entry.get("path").and_then(Value::as_str) == path)
        {
            continue;
        }
        entries.push(old_entry.clone());
    }
}

/// Restores the parts of `_ref` and `_refProperties` the form does not collect.
///
/// The builder writes `type`/`label`/`propName` per custom definition; the
/// console also writes `required` and `labelText`
/// (`docs/api/10-managed-objects.md`).
fn carry_ref_properties(old_node: &Value, node: &mut Value) {
    let Some(old_properties) = old_node.get("properties").and_then(Value::as_object) else {
        return;
    };
    let Some(properties) = node.get_mut("properties").and_then(Value::as_object_mut) else {
        return;
    };
    // A member the builder never writes — `_ref` and `_refProperties` are all it
    // knows — is the tenant's, so it survives. A *missing custom definition* is
    // not: those are `spec.ref_properties`, and dropping one is intent.
    for (key, definition) in old_properties {
        if !properties.contains_key(key) {
            properties.insert(key.clone(), definition.clone());
        }
    }
    for (key, definition) in properties.iter_mut() {
        if let Some(old) = old_properties.get(key) {
            carry_extras(old, definition, |key| matches!(key, "type" | "properties"));
        }
    }
    let (Some(old_definitions), Some(definitions)) = (
        old_properties
            .get("_refProperties")
            .and_then(|value| value.pointer("/properties"))
            .and_then(Value::as_object),
        properties
            .get_mut("_refProperties")
            .and_then(|value| value.pointer_mut("/properties"))
            .and_then(Value::as_object_mut),
    ) else {
        return;
    };
    for (name, definition) in definitions.iter_mut() {
        if let Some(old) = old_definitions.get(name) {
            carry_extras(old, definition, |key| {
                matches!(key, "type" | "label" | "propName")
            });
        }
    }
}

/// The property `object` holds at `key`, if it has one.
fn existing_property(doc: &Value, object: &str, key: &str) -> Option<Value> {
    crate::managed::api::object_named(doc, object)
        .ok()
        .and_then(crate::managed::state::properties)
        .and_then(|properties| properties.get(key))
        .cloned()
}

/// The `schema.order` entry `field_key` follows: `None` when it is first,
/// and the whole result is `None` when the object does not order it at all.
///
/// A neighbour rather than an index, because a self-referential pair removes
/// two entries from the one list before either is put back — an index read
/// before both removals is stale for the second insertion.
fn order_predecessor(object: &Value, field_key: &str) -> Option<Option<String>> {
    let order = object.pointer("/schema/order")?.as_array()?;
    let at = order
        .iter()
        .position(|value| value.as_str() == Some(field_key))?;
    Some(
        at.checked_sub(1)
            .and_then(|before| order[before].as_str().map(str::to_string)),
    )
}

/// Adds `field_key` to `schema.order`, putting it back behind the entry it
/// followed when the edit found it there.
///
/// Appending would shuffle the console's field list on a save that changed
/// nothing else; `rename_order_key` already keeps a renamed field in place. A
/// predecessor that is itself missing — the other half of a self-referential
/// pair, not yet re-inserted — leaves the key appended, and the second call
/// puts that one back in front of it.
fn place_order_key(
    object: &mut Value,
    field_key: &str,
    after: Option<Option<String>>,
) -> Result<(), String> {
    append_order_key(object, field_key)?;
    let (Some(after), Some(order)) = (
        after,
        object
            .pointer_mut("/schema/order")
            .and_then(Value::as_array_mut),
    ) else {
        return Ok(());
    };
    let Some(current) = order
        .iter()
        .position(|value| value.as_str() == Some(field_key))
    else {
        return Ok(());
    };
    let at = match &after {
        None => Some(0),
        Some(predecessor) => order
            .iter()
            .position(|value| value.as_str() == Some(predecessor.as_str()))
            .map(|before| before + 1),
    };
    let Some(at) = at else {
        return Ok(());
    };
    let entry = order.remove(current);
    order.insert(at.min(order.len()), entry);
    Ok(())
}

/// Changes only the outer read-default key on an existing relationship end.
/// A flag-only edit must preserve even absent attributes on older schemas.
pub(super) fn apply_relationship_return_by_default(
    doc: &Value,
    spec: &RelationshipSpec,
    value: bool,
) -> Result<Value, String> {
    crate::managed::state::validate_property_key(&spec.key)?;
    crate::managed::api::object_named(doc, &spec.target_object)
        .map_err(|error| error.to_string())?;
    let mut updated = doc.clone();
    let object = crate::managed::api::object_named_mut(&mut updated, &spec.source_object)
        .map_err(|error| error.to_string())?;
    let property = properties_mut(object)?
        .get_mut(&spec.key)
        .filter(|property| {
            parse_relationship(property).is_some_and(|existing| {
                existing.target == spec.target_object && existing.forward == spec.forward
            })
        })
        .ok_or_else(|| {
            format!(
                "field '{}' does not match the requested relationship",
                spec.key
            )
        })?;
    property["returnByDefault"] = Value::Bool(value);
    Ok(updated)
}

/// Applies relationship intent to a complete managed config document.
///
/// The old pair is removed before collision checks and insertion, which keeps
/// key renames, target repoints, dropped reverses, and self-references coherent.
pub fn apply_relationship_spec(
    doc: &Value,
    spec: &RelationshipSpec,
    previous: Option<&PreviousRelationship>,
) -> Result<Value, String> {
    crate::managed::api::object_named(doc, &spec.source_object)
        .map_err(|error| error.to_string())?;
    crate::managed::api::object_named(doc, &spec.target_object)
        .map_err(|error| error.to_string())?;
    crate::managed::state::validate_property_key(&spec.key)?;
    if spec.reverse != ReverseCardinality::None {
        if spec.reverse_key.is_empty() {
            return Err(
                "Reverse property key is required when a reverse relationship is selected".into(),
            );
        }
        crate::managed::state::validate_property_key(&spec.reverse_key)?;
        if spec.source_object == spec.target_object && spec.key == spec.reverse_key {
            return Err(
                "A self-referential relationship needs different forward and reverse property keys"
                    .into(),
            );
        }
    }

    if let Some(previous) = previous {
        // A reverse is identified by object AND key: moving it to a new
        // target is a retarget, not a rename, and is not this guard's to
        // refuse (whether retargeting a mapped pair is safe is unmeasured).
        let reverse_renamed = spec.reverse != ReverseCardinality::None
            && previous.old_target == spec.target_object
            && previous
                .old_reverse_key
                .as_deref()
                .is_some_and(|old| old != spec.reverse_key);
        if previous.old_key != spec.key || reverse_renamed {
            return Err(crate::managed::state::RELATIONSHIP_RENAME_REFUSAL.into());
        }
    }

    // Read the pair this edit started from before it is removed: everything the
    // form does not model is carried across from it, and each property goes
    // back to the `schema.order` slot it came from.
    let old_source = previous
        .and_then(|previous| existing_property(doc, &spec.source_object, &previous.old_key));
    let source_order = previous.and_then(|previous| {
        crate::managed::api::object_named(doc, &spec.source_object)
            .ok()
            .and_then(|object| order_predecessor(object, &previous.old_key))
    });
    let old_reverse = previous.and_then(|previous| {
        existing_property(
            doc,
            &previous.old_target,
            previous.old_reverse_key.as_deref()?,
        )
    });
    // A repointed target moves the reverse property to another object, where the
    // slot it held on the old one means nothing.
    let reverse_order = previous
        .filter(|previous| previous.old_target == spec.target_object)
        .and_then(|previous| {
            crate::managed::api::object_named(doc, &previous.old_target)
                .ok()
                .and_then(|object| order_predecessor(object, previous.old_reverse_key.as_deref()?))
        });
    let repointed_from = previous.map(|previous| format!("managed/{}", previous.old_target));

    let mut updated = doc.clone();
    if let Some(previous) = previous {
        remove_relationship_property(&mut updated, &spec.source_object, &previous.old_key, true)?;
        if let Some(reverse_key) = &previous.old_reverse_key {
            // Gone for good unless this edit rewrites it in place; only then
            // does it keep its required entry and escape the delete rules.
            let removed =
                !spec.reverse.writes_target_property() || previous.old_target != spec.target_object;
            if checked_reverse(
                doc,
                &spec.source_object,
                &previous.old_key,
                &previous.old_target,
                reverse_key,
                removed,
            )? {
                remove_relationship_property(
                    &mut updated,
                    &previous.old_target,
                    reverse_key,
                    removed,
                )?;
            }
        }
    }

    ensure_doc_property_available(&updated, &spec.source_object, &spec.key)?;
    // Only the cardinalities that actually write to the target need its slot
    // free; `Dangling` leaves the target untouched, so a property appearing
    // there since the form opened is not this write's collision to report.
    if spec.reverse.writes_target_property() {
        ensure_doc_property_available(&updated, &spec.target_object, &spec.reverse_key)?;
    }

    let source = crate::managed::api::object_named_mut(&mut updated, &spec.source_object)
        .map_err(|error| error.to_string())?;
    let mut property = source_property(spec);
    if let Some(old) = &old_source {
        carry_unmodelled(old, &mut property, repointed_from.as_deref());
    }
    match (spec.return_by_default, old_source.as_ref()) {
        (Some(value), _) => property["returnByDefault"] = Value::Bool(value),
        (None, Some(old)) => keep_key(old, &mut property, "returnByDefault"),
        (None, None) => {}
    }
    properties_mut(source)?.insert(spec.key.clone(), property);
    place_order_key(source, &spec.key, source_order)?;
    set_required(source, &spec.key, spec.required)?;

    if let Some(mut property) = reverse_property(spec) {
        // The reverse end points back at the source object, which this form
        // cannot change, so none of its entries is ever repointed away.
        if let Some(old) = &old_reverse {
            carry_unmodelled(old, &mut property, None);
            // The form models the source end only; the reverse end's flags
            // are the builder's defaults. Rewriting the same reverse in place
            // keeps the tenant's instead.
            if previous.is_some_and(|previous| previous.old_target == spec.target_object)
                && is_many(old) == is_many(&property)
            {
                keep_reverse_attributes(old, &mut property);
            }
        }
        let target = crate::managed::api::object_named_mut(&mut updated, &spec.target_object)
            .map_err(|error| error.to_string())?;
        properties_mut(target)?.insert(spec.reverse_key.clone(), property);
        place_order_key(target, &spec.reverse_key, reverse_order)?;
    }
    Ok(updated)
}

/// The fields `relationship restore` puts back: the ones measured to be
/// overwritten (`title`, `description`) or trimmed (`query.fields`) when a
/// relationship is recreated in the console.
pub const RESTORED_METADATA: &[&str] = &["title", "description", "query.fields"];

/// Merges a saved relationship property's metadata into the current one —
/// [`RESTORED_METADATA`] and nothing else, so a snapshot older than a
/// structural change cannot undo it. `title`/`description` are restored on
/// the property and, for a has-many, on its `items`; `query.fields` on each
/// `resourceCollection` entry whose `path` the saved one also has. A field the
/// snapshot lacks is left alone. Returns the document and a line per change.
pub fn apply_relationship_metadata(
    doc: &Value,
    object: &str,
    key: &str,
    saved: &Value,
) -> Result<(Value, Vec<String>), String> {
    let mut doc = doc.clone();
    let target = crate::managed::api::object_named_mut(&mut doc, object)
        .map_err(|error| error.to_string())?;
    let property = properties_mut(target)?
        .get_mut(key)
        .ok_or_else(|| format!("field '{object}.{key}' does not exist"))?;
    if !crate::managed::state::is_relationship_property(property) {
        return Err(format!("field '{object}.{key}' is not a relationship"));
    }
    if !crate::managed::state::is_relationship_property(saved) {
        return Err(format!("the saved '{object}.{key}' is not a relationship"));
    }
    if property.get("type") != saved.get("type") {
        return Err(format!(
            "'{object}.{key}' is {} now and {} in the snapshot; restore only merges metadata \
             into the same shape",
            property.get("type").unwrap_or(&Value::Null),
            saved.get("type").unwrap_or(&Value::Null)
        ));
    }
    let mut changes = Vec::new();
    let label = format!("{object}.{key}");
    let mut copy = |into: &mut Value, from: &Value, field: &str, at: &str| {
        if let Some(value) = from.get(field)
            && into.get(field) != Some(value)
            && let Some(map) = into.as_object_mut()
        {
            changes.push(format!("{label}{at}.{field} = {value}"));
            map.insert(field.to_string(), value.clone());
        }
    };
    for field in ["title", "description"] {
        copy(property, saved, field, "");
    }
    let array = property.get("type").and_then(Value::as_str) == Some("array");
    if array
        && let (Some(items), Some(saved_items)) = (property.get_mut("items"), saved.get("items"))
    {
        for field in ["title", "description"] {
            copy(items, saved_items, field, ".items");
        }
    }
    let node = if array {
        property.get_mut("items")
    } else {
        Some(&mut *property)
    };
    let saved_node = if array {
        saved.get("items")
    } else {
        Some(saved)
    };
    if let (Some(node), Some(saved_node)) = (node, saved_node) {
        let saved_entries = saved_node
            .get("resourceCollection")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for entry in node
            .get_mut("resourceCollection")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let path = entry
                .get("path")
                .and_then(Value::as_str)
                .map(str::to_string);
            let Some(saved_entry) = saved_entries
                .iter()
                .find(|candidate| candidate.get("path").and_then(Value::as_str) == path.as_deref())
            else {
                continue;
            };
            let Some(fields) = saved_entry.pointer("/query/fields") else {
                continue;
            };
            if entry.pointer("/query/fields") == Some(fields) {
                continue;
            }
            let Some(entry_map) = entry.as_object_mut() else {
                continue;
            };
            let query = entry_map
                .entry("query".to_string())
                .or_insert_with(|| Value::Object(serde_json::Map::new()));
            if let Some(query) = query.as_object_mut() {
                query.insert("fields".into(), fields.clone());
                changes.push(format!(
                    "{label} {} query.fields = {fields}",
                    path.as_deref().unwrap_or("?")
                ));
            }
        }
    }
    Ok((doc, changes))
}

/// Deletes a relationship property and, when it names one, its reverse on the
/// target object. Both ends go in one document so the write never leaves a
/// reverse pointing at a property that no longer exists.
///
/// Each end is held to the same rules as `field delete` — a standard field is
/// not deletable — and the reverse is deleted only if [`checked_reverse`]
/// says it really is this relationship's other end. A multi-target end is
/// refused: one relationship among several would take the whole property with
/// it. A reverse that does not exist is fine.
pub fn apply_delete_relationship(
    doc: &Value,
    source_object: &str,
    key: &str,
) -> Result<Value, String> {
    let source =
        crate::managed::api::object_named(doc, source_object).map_err(|error| error.to_string())?;
    let property = crate::managed::state::properties(source)
        .and_then(|properties| properties.get(key))
        .ok_or_else(|| format!("field '{source_object}.{key}' no longer exists"))?;
    let parsed = parse_relationship(property)
        .ok_or_else(|| format!("field '{source_object}.{key}' is not a relationship"))?;
    ensure_single_target(source_object, key, property)?;
    ensure_deletable(source, source_object, key, property)?;

    let reverse = match &parsed.reverse_key {
        Some(reverse_key)
            if checked_reverse(doc, source_object, key, &parsed.target, reverse_key, true)? =>
        {
            Some(reverse_key.clone())
        }
        _ => None,
    };

    let mut updated = doc.clone();
    remove_relationship_property(&mut updated, source_object, key, true)?;
    if let Some(reverse_key) = reverse {
        remove_relationship_property(&mut updated, &parsed.target, &reverse_key, true)?;
    }
    Ok(updated)
}

/// Whether `source_object.key`'s declared reverse `target.reverse_key` exists
/// and may be removed along with it. The one rule for every verb that drops a
/// reverse — `relationship delete`, and `relationship set` dropping or
/// moving one — because the invariant belongs to the property being removed,
/// not to the verb that removes it.
///
/// It must be a relationship that names the source among its targets and
/// names this key, or no key, as its own reverse: anything else (a scalar,
/// another relationship) is somebody else's property. When `removed` — gone
/// for good, not rewritten in place — it must also be single-target and
/// deletable under `field delete`'s rules.
fn checked_reverse(
    doc: &Value,
    source_object: &str,
    key: &str,
    target: &str,
    reverse_key: &str,
    removed: bool,
) -> Result<bool, String> {
    let target_def =
        crate::managed::api::object_named(doc, target).map_err(|error| error.to_string())?;
    let Some(reverse) =
        crate::managed::state::properties(target_def).and_then(|p| p.get(reverse_key))
    else {
        return Ok(false);
    };
    let source_path = format!("managed/{source_object}");
    // Read the shape directly, not through `parse_relationship`: that is the
    // single-target editor's parser and refuses a collection whose *first*
    // path is not `managed/`, which made this check depend on target order.
    let reciprocal = crate::managed::state::is_relationship_property(reverse)
        && declared_reverse_key(reverse).is_none_or(|named| named == key)
        && relationship_targets(reverse).contains(&source_path.as_str());
    if !reciprocal {
        return Err(format!(
            "'{source_object}.{key}' declares '{target}.{reverse_key}' as its reverse, but that \
             property is not a relationship back to it; refusing to remove it. Use `field \
             delete {source_object}.{key}` to remove only this end"
        ));
    }
    if removed {
        ensure_single_target(target, reverse_key, reverse)?;
        ensure_deletable(target_def, target, reverse_key, reverse)?;
    }
    Ok(true)
}

/// The reverse key a relationship declares, through `items` for an array,
/// whatever its targets are.
pub(crate) fn declared_reverse_key(property: &Value) -> Option<&str> {
    let node = property.get("items").unwrap_or(property);
    if node.get("reverseRelationship").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    node.get("reversePropertyName").and_then(Value::as_str)
}

/// The `resourceCollection` paths of a relationship, through `items` for an
/// array.
pub(crate) fn relationship_targets(property: &Value) -> Vec<&str> {
    let node = property.get("items").unwrap_or(property);
    node.get("resourceCollection")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.get("path").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default()
}

fn ensure_single_target(object_name: &str, key: &str, property: &Value) -> Result<(), String> {
    match relationship_targets(property).len() {
        0 | 1 => Ok(()),
        n => Err(format!(
            "'{object_name}.{key}' is a relationship to {n} object types; removing it would \
             remove every one of them, and aic cannot remove one. Edit it with `field` \
             commands or the console"
        )),
    }
}

fn ensure_deletable(
    object_def: &Value,
    object_name: &str,
    key: &str,
    property: &Value,
) -> Result<(), String> {
    if crate::managed::state::field_capability_for_property(object_def, key, property).delete {
        Ok(())
    } else {
        Err(format!(
            "'{object_name}.{key}' is a standard field and cannot be deleted"
        ))
    }
}

fn remove_relationship_property(
    doc: &mut Value,
    object_name: &str,
    key: &str,
    remove_required: bool,
) -> Result<(), String> {
    let object = crate::managed::api::object_named_mut(doc, object_name)
        .map_err(|error| error.to_string())?;
    if let Some(properties) = object
        .pointer_mut("/schema/properties")
        .and_then(Value::as_object_mut)
    {
        properties.remove(key);
    }
    remove_order_key(object, key)?;
    if remove_required {
        set_required(object, key, false)?;
    }
    Ok(())
}

fn ensure_doc_property_available(doc: &Value, object_name: &str, key: &str) -> Result<(), String> {
    let object =
        crate::managed::api::object_named(doc, object_name).map_err(|error| error.to_string())?;
    if crate::managed::state::properties(object)
        .is_some_and(|properties| properties.contains_key(key))
    {
        return Err(format!("field '{key}' already exists"));
    }
    Ok(())
}

/// Parses a managed schema relationship property into its editable data.
pub fn parse_relationship(property: &Value) -> Option<ParsedRelationship> {
    if !crate::managed::state::is_relationship_property(property) {
        return None;
    }
    let forward = if property.get("type").and_then(Value::as_str) == Some("array") {
        Cardinality::Many
    } else {
        Cardinality::One
    };
    let node = match forward {
        Cardinality::One => property,
        Cardinality::Many => property.get("items")?,
    };
    let target = node
        .pointer("/resourceCollection/0/path")
        .and_then(Value::as_str)?
        .strip_prefix("managed/")?
        .to_string();
    let reverse_key = (node.get("reverseRelationship").and_then(Value::as_bool) == Some(true))
        .then(|| {
            node.get("reversePropertyName")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .flatten();
    let ref_property_names = node
        .pointer("/properties/_refProperties/properties")
        .and_then(Value::as_object)
        .map(|properties| {
            properties
                .keys()
                .filter(|key| key.as_str() != "_id")
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    Some(ParsedRelationship {
        forward,
        target,
        reverse_key,
        searchable: property
            .get("searchable")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        viewable: property
            .get("viewable")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        user_editable: property
            .get("userEditable")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        validate: node
            .get("validate")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        ref_property_names,
    })
}

/// Extracts custom relationship metadata definitions while preserving their labels and types.
pub fn parse_ref_properties(property: &Value) -> Vec<RefProperty> {
    let node = if property.get("type").and_then(Value::as_str) == Some("array") {
        property.get("items")
    } else {
        Some(property)
    };
    node.and_then(|node| node.pointer("/properties/_refProperties/properties"))
        .and_then(Value::as_object)
        .map(|properties| {
            properties
                .iter()
                .filter_map(|(name, definition)| {
                    if name == "_id" {
                        return None;
                    }
                    let kind = match definition.get("type").and_then(Value::as_str) {
                        Some("number") | Some("integer") => {
                            crate::managed::state::RefPropType::Number
                        }
                        Some("boolean") => crate::managed::state::RefPropType::Boolean,
                        _ => crate::managed::state::RefPropType::String,
                    };
                    Some(RefProperty {
                        name: name.clone(),
                        label: definition
                            .get("label")
                            .and_then(Value::as_str)
                            .unwrap_or(name)
                            .to_string(),
                        kind,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The reverse cardinality a relationship already has, read off the target
/// object rather than the source's declaration — the source only names the
/// reverse property, it does not say what shape it is
/// (`docs/api/10-managed-objects.md`).
///
/// A name the target does not carry is [`ReverseCardinality::Dangling`], so
/// every caller that round-trips an existing relationship re-states what the
/// tenant has instead of silently deciding to create the missing property or to
/// drop the claim. Shared by the TUI form and `aic managed relationship set`.
pub fn existing_reverse_cardinality(
    doc: &Value,
    target: &str,
    reverse_key: Option<&str>,
) -> ReverseCardinality {
    let Some(reverse_key) = reverse_key else {
        return ReverseCardinality::None;
    };
    crate::managed::api::object_named(doc, target)
        .ok()
        .and_then(crate::managed::state::properties)
        .and_then(|properties| properties.get(reverse_key))
        .map_or(ReverseCardinality::Dangling, |property| {
            if property.get("type").and_then(Value::as_str) == Some("array") {
                ReverseCardinality::Many
            } else {
                ReverseCardinality::One
            }
        })
}

/// A relationship whose `reversePropertyName` names a property the target
/// object does not have.
#[derive(Debug, PartialEq, Eq)]
pub struct DanglingReverse {
    pub source_object: String,
    pub key: String,
    pub target_object: String,
    pub reverse_key: String,
}

/// Every dangling reverse in a whole `config/managed` document, sorted by
/// source object then key.
///
/// `config/managed` runs no cross-object reverse-property validation on write
/// (`docs/api/10-managed-objects.md`), so a half-declared pair is accepted and
/// stored — and Ping ships six of them, on the stock `alpha_application` and
/// `bravo_application` objects. The missing side is absent from the runtime as
/// well as the schema: `GET /openidm/managed/alpha_user/<id>/applications`
/// 404s exactly as an invented field name does (verified 2026-08-21). So this
/// reports a tenant defect, not a gap in anything that reads the schema.
///
/// Relationships pointing outside `managed/` (`alpha_user.authzRoles` ->
/// `internal/role`) are skipped: their target is not in this document, so
/// there is nothing to check against.
pub fn dangling_reverses(doc: &Value) -> Vec<DanglingReverse> {
    let mut found = Vec::new();
    for object in doc
        .get("objects")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(source_object) = object.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(properties) = crate::managed::state::properties(object) else {
            continue;
        };
        for (key, property) in properties {
            let Some(parsed) = parse_relationship(property) else {
                continue;
            };
            let Some(reverse_key) = parsed.reverse_key else {
                continue;
            };
            let present = crate::managed::api::object_named(doc, &parsed.target)
                .ok()
                .and_then(crate::managed::state::properties)
                .is_some_and(|target| target.contains_key(&reverse_key));
            if !present {
                found.push(DanglingReverse {
                    source_object: source_object.to_string(),
                    key: key.clone(),
                    target_object: parsed.target,
                    reverse_key,
                });
            }
        }
    }
    found.sort_by(|a, b| (&a.source_object, &a.key).cmp(&(&b.source_object, &b.key)));
    found
}

pub fn start_record_count(app: &mut App, draft: RenameObjectState) {
    let tenant = draft.tenant_name.clone();
    let old_name = draft.old_name.clone();
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = crate::managed::api::count_records(&tenant, &old_name)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::RenameRecordCount {
            draft,
            result,
        }));
    });
}

/// Counts records in the background before confirming a managed-object delete.
pub fn start_object_record_count(app: &mut App, draft: DeleteObjectState) {
    let tenant = draft.tenant_name.clone();
    let object_name = draft.object_name.clone();
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        // Keep the RecordCount as-is: collapsing AtLeast(n) to n would report
        // "100 records" for an object holding thousands, in a confirm modal
        // whose whole job is telling the user how much is at stake.
        let result = crate::managed::api::count_records(&tenant, &object_name)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::DeleteObjectRecordCount {
            draft,
            result,
        }));
    });
}

pub fn execute_rename_object(app: &mut App, request: RenameObjectRequest, confirmed_prod: bool) {
    let undo_id = match app.undo.record_unconfirmed(config_undo_entry(
        &request.tenant_name,
        &request.previous_doc,
        format!("Revert managed object rename {}", request.new_name),
    )) {
        Ok(id) => id,
        Err(error) => {
            app.push_toast(
                ToastKind::Error,
                format!("Rename cancelled: failed to record undo: {error}"),
            );
            return;
        }
    };
    let tenant = request.tenant_name.clone();
    app.managed
        .in_flight_writes
        .insert((tenant.clone(), request.old_name.clone()));
    app.managed.clear_active_drafts();
    app.input_mode = InputMode::Normal;
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = rename_object_request(&request, confirmed_prod)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::RenameResult {
            tenant,
            old_name: request.old_name,
            new_name: request.new_name,
            undo_id,
            result,
        }));
    });
}

/// Deletes a custom managed object through a guarded whole-document replace.
pub fn execute_delete_object(app: &mut App, request: DeleteObjectRequest, confirmed_prod: bool) {
    let inbound_count = inbound_relationships(&request.previous_doc, &request.object_name).len();
    let undo_id = match app.undo.record_unconfirmed(config_undo_entry(
        &request.tenant_name,
        &request.previous_doc,
        format!("Restore managed object {}", request.object_name),
    )) {
        Ok(id) => id,
        Err(error) => {
            app.push_toast(
                ToastKind::Error,
                format!("Delete cancelled: failed to record undo: {error}"),
            );
            return;
        }
    };
    let tenant = request.tenant_name.clone();
    app.managed
        .in_flight_writes
        .insert((tenant.clone(), request.object_name.clone()));
    app.managed.clear_active_drafts();
    app.input_mode = InputMode::Normal;
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = delete_object_request(&request, confirmed_prod)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::DeleteObjectResult {
            tenant,
            object_name: request.object_name,
            inbound_count,
            undo_id,
            result,
        }));
    });
}

pub fn execute_create_object(app: &mut App, request: CreateObjectRequest, confirmed_prod: bool) {
    let undo_id = match app.undo.record_unconfirmed(config_undo_entry(
        &request.tenant_name,
        &request.previous_doc,
        format!("Remove managed object {}", request.name),
    )) {
        Ok(id) => id,
        Err(error) => {
            app.push_toast(
                ToastKind::Error,
                format!("Create cancelled: failed to record undo: {error}"),
            );
            return;
        }
    };
    app.managed.clear_active_drafts();
    app.input_mode = InputMode::Normal;
    let tenant = request.tenant_name.clone();
    let name = request.name.clone();
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = create_object_request(&request, confirmed_prod)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::CreateResult {
            tenant,
            name,
            undo_id,
            result,
        }));
    });
}

/// The relationship form's fields as the pure spec the transforms take. Split
/// out of `commit_relationship` so a test can drive the whole path — form ->
/// spec -> document — rather than restating the mapping and drifting from it.
fn relationship_spec_from_form(
    form: &crate::managed::state::RelationshipFormState,
    target_object: String,
) -> RelationshipSpec {
    RelationshipSpec {
        source_object: form.source_object.clone(),
        key: form.key.trimmed().to_string(),
        title: form.title.trimmed().to_string(),
        description: form.description.trimmed().to_string(),
        target_object,
        forward: form.forward,
        reverse: form.reverse,
        reverse_key: form.reverse_key.trimmed().to_string(),
        searchable: form.searchable,
        viewable: form.viewable,
        return_by_default: None,
        user_editable: form.user_editable,
        required: form.required,
        validate: form.validate,
        ref_properties: form.ref_properties.clone(),
    }
}

/// Validates and submits the active relationship form as a whole-document write.
pub fn commit_relationship(app: &mut App) {
    let Some(form) = app.managed.relationship_form.as_mut() else {
        return;
    };
    let Some(target_object) = form.target_name.clone() else {
        form.error = Some("Choose a target object".into());
        return;
    };
    if form.reverse != ReverseCardinality::None && form.reverse_key.trimmed().is_empty() {
        form.error =
            Some("Reverse property key is required when a reverse relationship is selected".into());
        return;
    }
    let spec = relationship_spec_from_form(form, target_object);
    if let Err(error) = apply_relationship_spec(&form.original_doc, &spec, form.previous.as_ref()) {
        form.error = Some(error);
        return;
    }
    let request = RelationshipWriteRequest {
        tenant_name: form.tenant_name.clone(),
        source_object: form.source_object.clone(),
        spec,
        previous: form.previous.clone(),
        previous_doc: form.original_doc.clone(),
    };
    if app
        .active_tenant()
        .is_some_and(|tenant| tenant.theme == TenantTheme::Production)
    {
        app.prod_confirm.pending = Some(PendingProdAction::Managed(ProdAction::WriteRelationship(
            Box::new(request),
        )));
        app.input_mode = InputMode::ProdConfirm;
    } else {
        execute_relationship_write(app, request, false);
    }
}

/// Validates and applies one custom `_refProperties` draft to a relationship form.
pub fn commit_ref_prop(
    form: &mut crate::managed::state::RelationshipFormState,
    draft: &crate::managed::state::RefPropDraft,
) -> Result<(), String> {
    let name = draft.name.trimmed();
    crate::managed::state::validate_property_key(name)?;
    if name == "_id" {
        return Err("_id is reserved".into());
    }
    if form
        .ref_properties
        .iter()
        .enumerate()
        .any(|(index, property)| property.name == name && Some(index) != draft.editing_index)
    {
        return Err(format!(
            "A custom relationship property named {name} already exists"
        ));
    }

    let property = RefProperty {
        name: name.to_string(),
        label: if draft.label.trimmed().is_empty() {
            name.to_string()
        } else {
            draft.label.trimmed().to_string()
        },
        kind: draft.kind,
    };
    if let Some(index) = draft.editing_index {
        let Some(existing) = form.ref_properties.get_mut(index) else {
            return Err("Custom relationship property no longer exists".into());
        };
        *existing = property;
    } else {
        form.ref_properties.push(property);
        form.ref_selected = form.ref_properties.len().saturating_sub(1);
    }
    Ok(())
}

pub fn execute_relationship_write(
    app: &mut App,
    request: RelationshipWriteRequest,
    confirmed_prod: bool,
) {
    let undo_id = match app.undo.record_unconfirmed(config_undo_entry(
        &request.tenant_name,
        &request.previous_doc,
        format!(
            "Revert relationship {}.{}",
            request.source_object, request.spec.key
        ),
    )) {
        Ok(id) => id,
        Err(error) => {
            app.push_toast(
                ToastKind::Error,
                format!("Relationship save cancelled: failed to record undo: {error}"),
            );
            return;
        }
    };
    app.managed
        .in_flight_writes
        .insert((request.tenant_name.clone(), request.source_object.clone()));
    app.managed.clear_active_drafts();
    app.input_mode = InputMode::Normal;
    let tenant = request.tenant_name.clone();
    let source_object = request.source_object.clone();
    let key = request.spec.key.clone();
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = relationship_write_request(&request, confirmed_prod)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::RelationshipResult {
            tenant,
            source_object,
            key,
            undo_id,
            result,
        }));
    });
}

/// The `repo.ds` half of a relationship write that only this verb can word:
/// a retarget of a mapped end, refused with the measured result. Everything
/// else a mapping would contradict — a new end over a leftover mapping, a
/// partner key a `reverseReference` does not read through — is refused at the
/// write boundary (`verify::transition_refusal`), which sees the whole
/// resulting document, including the targets a multi-target edit preserves.
pub async fn refuse_mapped_retarget(
    tenant: &str,
    spec: &RelationshipSpec,
    previous: Option<&PreviousRelationship>,
) -> crate::Result<()> {
    // Only a retarget reads repo.ds: a title-only edit must not depend on it
    // being readable (Sol round 7).
    let Some(previous) = previous.filter(|previous| previous.old_target != spec.target_object)
    else {
        return Ok(());
    };
    let repo_ds = crate::managed::api::get_repo_ds(tenant).await?;
    crate::managed::verify::repoint_refusal(
        &repo_ds,
        &spec.source_object,
        &previous.old_key,
        &previous.old_target,
        previous.old_reverse_key.as_deref(),
        &spec.target_object,
    )
    .map_err(crate::Error::Config)
}

/// The `repo.ds` half of an object rename.
pub async fn refuse_mapped_rename(tenant: &str, object: &str) -> crate::Result<()> {
    let repo_ds = crate::managed::api::get_repo_ds(tenant).await?;
    crate::managed::verify::rename_refusal(&repo_ds, object).map_err(crate::Error::Config)
}

pub(super) async fn deleted_object_mappings(
    tenant: &str,
    names: &[&str],
) -> crate::Result<Vec<String>> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let repo_ds = crate::managed::api::get_repo_ds(tenant).await?;
    Ok(names
        .iter()
        .filter(|name| !super::verify::per_type_sections(&repo_ds, name).is_empty())
        .map(|name| name.to_string())
        .collect())
}

pub(super) fn scoped_managed_command(command: &str, tenant: &str) -> String {
    scoped_managed_command_in_project(command, tenant, crate::config::explicit_project_root())
}

fn scoped_managed_command_in_project(
    command: &str,
    tenant: &str,
    project: Option<&std::path::Path>,
) -> String {
    use crate::cli::shell_quote;
    let project_flag = project
        .and_then(std::path::Path::to_str)
        .map_or_else(String::new, |path| {
            format!(" --project={}", shell_quote(path))
        });
    let mut hint = format!(
        "`aic managed {command} --tenant={}{project_flag}`",
        shell_quote(tenant)
    );
    if project.is_some_and(|path| path.to_str().is_none()) {
        hint.push_str(" from the original project directory");
    }
    hint
}

pub(super) fn object_mapping_leftover_notice(tenant: &str, name: &str) -> String {
    let command = empty_entry_repair_command(tenant, name, false);
    format!("config/repo.ds still has managed/{name}. For a generated empty entry, run {command}")
}

fn object_mapping_leftover_toast(command: &str) -> String {
    format!("Managed tab · / then Ctrl+P\n {command}")
}

pub(super) fn empty_entry_repair_command(tenant: &str, name: &str, dry_run: bool) -> String {
    empty_entry_repair_command_in_project(
        tenant,
        name,
        dry_run,
        crate::config::explicit_project_root(),
    )
}

fn empty_entry_repair_command_in_project(
    tenant: &str,
    name: &str,
    dry_run: bool,
    project: Option<&std::path::Path>,
) -> String {
    let name = crate::cli::shell_quote(name);
    let dry_run = if dry_run { " --dry-run" } else { "" };
    scoped_managed_command_in_project(
        &format!("relationship repair {name} --empty-entry{dry_run}"),
        tenant,
        project,
    )
}

pub(super) fn object_mapping_check_failed(error: &crate::Error) -> String {
    format!("Could not check config/repo.ds for leftover per-type entries ({error})")
}

async fn deleted_object_mapping_commands(
    tenant: &str,
    names: &[&str],
) -> Result<Vec<String>, String> {
    deleted_object_mappings(tenant, names)
        .await
        .map(|names| {
            names
                .iter()
                .map(|name| empty_entry_repair_command(tenant, name, false))
                .collect()
        })
        .map_err(|error| object_mapping_check_failed(&error))
}

fn report_object_mapping_commands(
    app: &mut App,
    tenant: &str,
    result: Result<Vec<String>, String>,
) {
    match result {
        Ok(commands) => {
            for command in commands {
                app.push_toast(ToastKind::Warning, object_mapping_leftover_toast(&command));
                let saved = app
                    .managed
                    .repair_commands
                    .entry(tenant.to_string())
                    .or_default();
                if !saved.contains(&command) {
                    saved.push(command);
                }
            }
        }
        Err(error) => app.push_toast(ToastKind::Warning, error),
    }
}

async fn relationship_write_request(
    request: &RelationshipWriteRequest,
    confirmed_prod: bool,
) -> crate::Result<ConfirmedWrite> {
    refuse_mapped_retarget(
        &request.tenant_name,
        &request.spec,
        request.previous.as_ref(),
    )
    .await?;
    let live = crate::managed::api::get_managed(&request.tenant_name).await?;
    let updated = apply_relationship_spec(&live, &request.spec, request.previous.as_ref())
        .map_err(crate::Error::Config)?;
    let expect = crate::managed::api::objects(&updated)?
        .iter()
        .filter_map(|object| {
            let name = object.get("name").and_then(Value::as_str)?;
            let before = crate::managed::api::object_named(&live, name).ok()?;
            (!crate::managed::api::object_content_equal(before, object)).then(|| {
                crate::managed::api::ConfigConfirm::ObjectContent {
                    name: name.to_string(),
                    content: object.clone(),
                }
            })
        })
        .collect::<Vec<_>>();
    crate::managed::api::replace_managed_readback(
        &request.tenant_name,
        &live,
        updated,
        &expect,
        confirmed_prod,
    )
    .await
    .map(|confirmed| confirmed.with_undo_base(&request.previous_doc, &live))
}

pub fn apply_relationship_result(
    app: &mut App,
    tenant: String,
    source_object: String,
    key: String,
    undo_id: UndoId,
    result: Result<ConfirmedWrite, String>,
) {
    match result {
        Ok(confirmed) => {
            let hint = confirm_undo(app, undo_id, confirmed.whole_doc_snapshot());
            app.managed
                .data
                .insert(tenant.clone(), LoadState::Loaded(confirmed.doc));
            app.managed
                .in_flight_writes
                .remove(&(tenant.clone(), source_object.clone()));
            if app
                .active_tenant()
                .is_some_and(|active| active.name == tenant)
                && let Some(index) = app
                    .managed
                    .matches(Some(&tenant))
                    .iter()
                    .position(|item| item.name == source_object)
            {
                app.managed.selected = index;
            }
            app.push_toast(
                ToastKind::Success,
                format!("Saved relationship {source_object}.{key}.{hint}"),
            );
        }
        Err(error) => {
            app.managed
                .in_flight_writes
                .remove(&(tenant, source_object.clone()));
            let _ = app.undo.mark_applied(undo_id, EntryStatus::Expired);
            app.push_toast(
                ToastKind::Error,
                format!("Relationship save failed: {source_object}.{key}: {error}"),
            );
        }
    }
}

async fn create_object_request(
    request: &CreateObjectRequest,
    confirmed_prod: bool,
) -> crate::Result<ConfirmedWrite> {
    let live = crate::managed::api::get_managed(&request.tenant_name).await?;
    if crate::managed::api::object_named(&live, &request.name).is_ok() {
        return Err(crate::Error::Config(format!(
            "managed object '{}' already exists (created since you opened the form)",
            request.name
        )));
    }
    let new_doc = create_object_in_doc(&live, &request.name, &request.title, &request.description)
        .map_err(crate::Error::Config)?;
    let expect = [crate::managed::api::ConfigConfirm::ObjectPresent {
        name: request.name.clone(),
    }];
    crate::managed::api::replace_managed_readback(
        &request.tenant_name,
        &live,
        new_doc,
        &expect,
        confirmed_prod,
    )
    .await
    .map(|confirmed| confirmed.with_undo_base(&request.previous_doc, &live))
}

pub fn apply_create_result(
    app: &mut App,
    tenant: String,
    name: String,
    undo_id: UndoId,
    result: Result<ConfirmedWrite, String>,
) {
    match result {
        Ok(confirmed) => {
            let hint = confirm_undo(app, undo_id, confirmed.whole_doc_snapshot());
            app.managed
                .data
                .insert(tenant.clone(), LoadState::Loaded(confirmed.doc));
            if app
                .active_tenant()
                .is_some_and(|active| active.name == tenant)
                && let Some(index) = app
                    .managed
                    .matches(Some(&tenant))
                    .iter()
                    .position(|item| item.name == name)
            {
                app.managed.selected = index;
                app.managed.property_selected = 0;
            }
            app.push_toast(
                ToastKind::Success,
                format!("Created managed object {name}.{hint}"),
            );
        }
        Err(error) => {
            let _ = app.undo.mark_applied(undo_id, EntryStatus::Expired);
            app.push_toast(
                ToastKind::Error,
                format!("Managed create failed: {name}: {error}"),
            );
        }
    }
}

async fn rename_object_request(
    request: &RenameObjectRequest,
    confirmed_prod: bool,
) -> crate::Result<ConfirmedWrite> {
    refuse_mapped_rename(&request.tenant_name, &request.old_name).await?;
    let live = crate::managed::api::get_managed(&request.tenant_name).await?;
    let live_old = crate::managed::api::object_named(&live, &request.old_name)?;
    let snapshot_old = crate::managed::api::object_named(&request.previous_doc, &request.old_name)?;
    if !write_base_matches(snapshot_old, live_old, WriteAttempt::First) {
        return Err(crate::Error::Config(
            "managed object changed since you opened it; refresh and retry".into(),
        ));
    }
    let (new_doc, _) = rename_object_in_doc(&live, &request.old_name, &request.new_name)
        .map_err(crate::Error::Config)?;
    let expect = [
        crate::managed::api::ConfigConfirm::ObjectAbsent {
            name: request.old_name.clone(),
        },
        crate::managed::api::ConfigConfirm::ObjectPresent {
            name: request.new_name.clone(),
        },
    ];
    crate::managed::api::replace_managed_readback(
        &request.tenant_name,
        &live,
        new_doc,
        &expect,
        confirmed_prod,
    )
    .await
    .map(|confirmed| confirmed.with_undo_base(&request.previous_doc, &live))
}

async fn delete_object_request(
    request: &DeleteObjectRequest,
    confirmed_prod: bool,
) -> crate::Result<DeleteObjectOutcome> {
    let live = crate::managed::api::get_managed(&request.tenant_name).await?;
    let live_object = crate::managed::api::object_named(&live, &request.object_name)?;
    let snapshot_object =
        crate::managed::api::object_named(&request.previous_doc, &request.object_name)?;
    if !write_base_matches(snapshot_object, live_object, WriteAttempt::First) {
        return Err(crate::Error::Config(
            "managed object changed since you opened it; refresh and retry".into(),
        ));
    }
    let (new_doc, _) =
        delete_object_in_doc(&live, &request.object_name).map_err(crate::Error::Config)?;
    let expect = [crate::managed::api::ConfigConfirm::ObjectAbsent {
        name: request.object_name.clone(),
    }];
    let confirmed = crate::managed::api::replace_managed_readback(
        &request.tenant_name,
        &live,
        new_doc,
        &expect,
        confirmed_prod,
    )
    .await?;
    let mapping_commands =
        deleted_object_mapping_commands(&request.tenant_name, &[&request.object_name]).await;
    Ok(DeleteObjectOutcome {
        confirmed: confirmed.with_undo_base(&request.previous_doc, &live),
        mapping_commands,
    })
}

pub fn apply_rename_result(
    app: &mut App,
    tenant: String,
    old_name: String,
    new_name: String,
    undo_id: UndoId,
    result: Result<ConfirmedWrite, String>,
) {
    app.managed
        .in_flight_writes
        .remove(&(tenant.clone(), old_name.clone()));
    match result {
        Ok(confirmed) => {
            let hint = confirm_undo(app, undo_id, confirmed.whole_doc_snapshot());
            app.managed
                .data
                .insert(tenant, LoadState::Loaded(confirmed.doc));
            app.push_toast(
                ToastKind::Success,
                format!("Renamed managed object {old_name} to {new_name}.{hint}"),
            );
        }
        Err(error) => {
            let _ = app.undo.mark_applied(undo_id, EntryStatus::Expired);
            app.push_toast(
                ToastKind::Error,
                format!("Managed rename failed: {old_name}: {error}"),
            );
        }
    }
}

pub fn apply_delete_object_result(
    app: &mut App,
    tenant: String,
    object_name: String,
    inbound_count: usize,
    undo_id: UndoId,
    result: Result<DeleteObjectOutcome, String>,
) {
    app.managed
        .in_flight_writes
        .remove(&(tenant.clone(), object_name.clone()));
    match result {
        Ok(DeleteObjectOutcome {
            confirmed,
            mapping_commands,
        }) => {
            let hint = confirm_undo(app, undo_id, confirmed.whole_doc_snapshot());
            // The object's hook slots went with it; tracking them would leave
            // each one in `script status` as missing.
            let untracked = match crate::scripts::sync::forget_object_hooks(&tenant, &object_name) {
                Ok(forgotten) if forgotten.is_empty() => String::new(),
                Ok(forgotten) => {
                    format!(" Untracked {} hook(s) from script sync.", forgotten.len())
                }
                Err(error) => format!(" Could not untrack its hooks from script sync: {error}."),
            };
            app.managed
                .data
                .insert(tenant.clone(), LoadState::Loaded(confirmed.doc));
            let suffix = if inbound_count == 0 {
                untracked
            } else {
                format!(" Also changed {inbound_count} inbound relationship(s).{untracked}")
            };
            app.push_toast(
                ToastKind::Success,
                format!("Deleted managed object {object_name}.{hint}{suffix}"),
            );
            report_object_mapping_commands(app, &tenant, mapping_commands);
        }
        Err(error) => {
            let _ = app.undo.mark_applied(undo_id, EntryStatus::Expired);
            app.push_toast(
                ToastKind::Error,
                format!("Managed delete failed: {object_name}: {error}"),
            );
        }
    }
}

#[derive(Debug)]
pub enum UndoFailure {
    Conflict(String),
    Failed(String),
}

pub fn build_edit_field_plan(app: &mut App) -> Option<ObjectReplacePlan> {
    let edit = app.managed.editing.as_mut()?;
    if app
        .managed
        .in_flight_writes
        .contains(&(edit.tenant_name.clone(), edit.object_name.clone()))
    {
        edit.error = Some("Write already in progress for this object".into());
        return None;
    }

    let spec = match edit.edit_spec() {
        Ok(spec) => spec,
        Err(message) => {
            edit.error = Some(message);
            return None;
        }
    };
    let applied = match apply_field_edit(&edit.original_object, &edit.field_key, &spec) {
        Ok(applied) => applied,
        Err(message) => {
            edit.error = Some(message);
            return None;
        }
    };
    if crate::managed::api::object_content_equal(&applied.object, &edit.original_object) {
        edit.error = Some("No changes to save".into());
        return None;
    }

    let success_message = if applied.renamed {
        format!(
            "Renamed managed field {}.{} to {}. Press ^Z to undo.",
            edit.object_name, edit.field_key, applied.field_key
        )
    } else {
        "Saved managed field attributes. Press ^Z to undo.".to_string()
    };

    Some(ObjectReplacePlan {
        tenant_name: edit.tenant_name.clone(),
        object_name: edit.object_name.clone(),
        previous_object: edit.original_object.clone(),
        new_object: applied.object,
        searchable_changed: applied.searchable_changed,
        success_message,
    })
}

pub fn build_add_field_plan(app: &mut App) -> Option<ObjectReplacePlan> {
    let draft = app.managed.add_field.as_mut()?;
    if app
        .managed
        .in_flight_writes
        .contains(&(draft.tenant_name.clone(), draft.object_name.clone()))
    {
        draft.error = Some("Write already in progress for this object".into());
        return None;
    }

    let spec = match add_field_spec_from_draft(draft) {
        Ok(spec) => spec,
        Err(message) => {
            draft.error = Some(message);
            return None;
        }
    };
    let applied = match apply_add_field(&draft.original_object, &spec) {
        Ok(applied) => applied,
        Err(message) => {
            draft.error = Some(message);
            return None;
        }
    };

    Some(ObjectReplacePlan {
        tenant_name: draft.tenant_name.clone(),
        object_name: draft.object_name.clone(),
        previous_object: draft.original_object.clone(),
        new_object: applied.object,
        searchable_changed: applied.searchable_changed,
        success_message: format!(
            "Added managed field {}.{}. Press ^Z to undo.",
            draft.object_name, applied.field_key
        ),
    })
}

fn add_field_spec_from_draft(draft: &AddFieldState) -> Result<AddFieldSpec, String> {
    draft.default_value.validate()?;
    Ok(AddFieldSpec {
        key: draft.key.value.clone(),
        field_type: draft.field_type(),
        title: Some(draft.title.trimmed().to_string()),
        description: Some(draft.description.trimmed().to_string()),
        required: draft.required,
        searchable: draft.searchable,
        viewable: draft.viewable,
        user_editable: draft.user_editable,
        enum_values: draft.parsed_enum_values()?,
        default_value: draft.parsed_default(),
        nullable: false,
        after: None,
    })
}

pub fn build_add_hook_plan(app: &mut App) -> Option<ObjectReplacePlan> {
    let draft = app.managed.add_hook.as_mut()?;
    if app
        .managed
        .in_flight_writes
        .contains(&(draft.tenant_name.clone(), draft.object_name.clone()))
    {
        draft.error = Some("Write already in progress for this object".into());
        return None;
    }

    let event = match draft.events.get(draft.selected).copied() {
        Some(event) => event,
        None => {
            draft.error = Some("No hook event available to add".into());
            return None;
        }
    };
    let new_object = match apply_add_hook(&draft.original_object, &draft.object_name, event) {
        Ok(object) => object,
        Err(message) => {
            draft.error = Some(message);
            return None;
        }
    };
    if crate::managed::api::object_content_equal(&new_object, &draft.original_object) {
        draft.error = Some("Hook already exists on this object".into());
        return None;
    }

    Some(ObjectReplacePlan {
        tenant_name: draft.tenant_name.clone(),
        object_name: draft.object_name.clone(),
        previous_object: draft.original_object.clone(),
        new_object,
        searchable_changed: false,
        success_message: format!(
            "Hook registered — edit it with `aic script pull managed/{}.{event}`",
            draft.object_name
        ),
    })
}

pub fn build_delete_field_plan(app: &mut App) -> Option<ObjectReplacePlan> {
    let pending = app.managed.pending_delete.as_ref()?;
    if app
        .managed
        .in_flight_writes
        .contains(&(pending.tenant_name.clone(), pending.object_name.clone()))
    {
        app.push_toast(
            ToastKind::Info,
            format!("Write already in progress: {}", pending.object_name),
        );
        return None;
    }

    let new_object = match apply_delete_field(
        &pending.original_object,
        &pending.field_key,
        &DeleteFieldSpec,
    ) {
        Ok(object) => object,
        Err(message) => {
            app.push_toast(ToastKind::Error, message);
            return None;
        }
    };
    let mut success_message = format!(
        "Deleted field {}.{}. Press ^Z to undo.",
        pending.object_name, pending.field_key
    );
    if pending.is_relationship {
        success_message = format!(
            "Deleted relationship {}.{}. Reverse links on the target were not changed. Press ^Z to undo.",
            pending.object_name, pending.field_key
        );
    }

    Some(ObjectReplacePlan {
        tenant_name: pending.tenant_name.clone(),
        object_name: pending.object_name.clone(),
        previous_object: pending.original_object.clone(),
        new_object,
        searchable_changed: false,
        success_message,
    })
}

/// Builds the undoable whole-object replacement plan for a property-key rename.
pub fn build_rename_field_plan(app: &mut App) -> Option<ObjectReplacePlan> {
    let rename = app.managed.renaming.as_mut()?;
    if app
        .managed
        .in_flight_writes
        .contains(&(rename.tenant_name.clone(), rename.object_name.clone()))
    {
        rename.error = Some("Write already in progress for this object".into());
        return None;
    }

    let spec = RenameFieldSpec {
        new_key: rename.key.value.clone(),
    };
    let new_object = match apply_rename_field(&rename.original_object, &rename.old_key, &spec) {
        Ok(object) => object,
        Err(message) => {
            rename.error = Some(message);
            return None;
        }
    };
    if crate::managed::api::object_content_equal(&new_object, &rename.original_object) {
        rename.error = Some("No changes to save".into());
        return None;
    }

    Some(ObjectReplacePlan {
        tenant_name: rename.tenant_name.clone(),
        object_name: rename.object_name.clone(),
        previous_object: rename.original_object.clone(),
        new_object,
        searchable_changed: false,
        success_message: format!(
            "Renamed managed field {}.{} to {}. Press ^Z to undo.",
            rename.object_name, rename.old_key, spec.new_key
        ),
    })
}

pub fn execute_update_plan(app: &mut App, plan: ObjectReplacePlan, confirmed_prod: bool) {
    let ObjectReplacePlan {
        tenant_name,
        object_name,
        previous_object,
        new_object,
        searchable_changed,
        success_message,
    } = plan;

    let undo_id = match app.undo.record_unconfirmed(object_undo_entry(
        &tenant_name,
        &object_name,
        &previous_object,
    )) {
        Ok(undo_id) => undo_id,
        Err(error) => {
            app.push_toast(
                ToastKind::Error,
                format!("Save cancelled: failed to record undo: {error}"),
            );
            return;
        }
    };

    set_cached_object(app, &tenant_name, &object_name, new_object.clone());
    app.managed
        .in_flight_writes
        .insert((tenant_name.clone(), object_name.clone()));
    app.managed
        .failed_writes
        .remove(&(tenant_name.clone(), object_name.clone()));
    app.managed.clear_active_drafts();
    app.input_mode = InputMode::Normal;

    let request = ObjectReplacePlan {
        tenant_name,
        object_name,
        previous_object,
        new_object,
        searchable_changed,
        success_message,
    };
    let event_tenant = request.tenant_name.clone();
    let event_object = request.object_name.clone();
    let event_previous_object = request.previous_object.clone();
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = replace_object_request(request, confirmed_prod)
            .await
            .map_err(|error| error.to_string());
        let _ = tx.send(AppEvent::Managed(Event::UpdateResult {
            tenant: event_tenant,
            object_name: event_object,
            undo_id,
            previous_object: event_previous_object,
            result,
        }));
    });
}

pub(super) fn object_undo_entry(tenant: &str, object_name: &str, previous: &Value) -> UndoEntry {
    UndoEntry::pending(
        tenant.to_string(),
        "managed",
        format!("Revert managed object {object_name}"),
        Sensitivity::TenantConfig,
        Capability::Undoable,
        Some(UndoOp::ManagedObjectReplace {
            tenant: tenant.to_string(),
            object_name: object_name.to_string(),
            body: previous.clone(),
        }),
        ConflictCheck::None,
    )
}

pub(super) fn config_undo_entry(tenant: &str, previous: &Value, description: String) -> UndoEntry {
    UndoEntry::pending(
        tenant.to_string(),
        "managed",
        description,
        Sensitivity::TenantConfig,
        Capability::Undoable,
        Some(UndoOp::ManagedConfigReplace {
            tenant: tenant.to_string(),
            body: previous.clone(),
        }),
        ConflictCheck::None,
    )
}

fn confirm_undo(app: &mut App, id: UndoId, snapshot: crate::Result<Value>) -> &'static str {
    match snapshot.and_then(|body| app.undo.confirm(id, body)) {
        Ok(()) => " Press ^Z to undo.",
        Err(error) => {
            app.push_toast(
                ToastKind::Warning,
                format!("Managed schema write confirmed, but undo is unavailable: {error}"),
            );
            ""
        }
    }
}

async fn replace_object_request(
    plan: ObjectReplacePlan,
    confirmed_prod: bool,
) -> crate::Result<UpdateOutcome> {
    let ObjectReplacePlan {
        tenant_name,
        object_name,
        previous_object,
        new_object,
        searchable_changed,
        success_message,
    } = plan;

    let confirmed = replace_object_with_snapshot(
        &tenant_name,
        &object_name,
        &previous_object,
        &new_object,
        confirmed_prod,
    )
    .await?;
    let undo_snapshot = object_undo_snapshot(&new_object, &confirmed);
    Ok(UpdateOutcome {
        object: confirmed,
        undo_snapshot,
        searchable_changed,
        success_message,
    })
}

async fn replace_object_with_snapshot(
    tenant_name: &str,
    object_name: &str,
    expected_current: &Value,
    replacement: &Value,
    confirmed_prod: bool,
) -> crate::Result<Value> {
    let (mut doc, current_object) =
        crate::managed::api::get_managed_with_object(tenant_name, object_name).await?;
    if !write_base_matches(expected_current, &current_object, WriteAttempt::First) {
        return Err(crate::Error::Config(format!(
            "remote managed object '{object_name}' changed since you opened it; refresh and retry"
        )));
    }

    let base = doc.clone();
    crate::managed::api::replace_object(&mut doc, object_name, replacement.clone())?;
    let expect = [crate::managed::api::ConfigConfirm::ObjectContent {
        name: object_name.to_string(),
        content: replacement.clone(),
    }];
    let confirmed = crate::managed::api::replace_managed_readback(
        tenant_name,
        &base,
        doc,
        &expect,
        confirmed_prod,
    )
    .await?;
    crate::managed::api::object_named(&confirmed.doc, object_name).cloned()
}

pub fn apply_update_result(
    app: &mut App,
    tenant: String,
    object_name: String,
    undo_id: UndoId,
    previous_object: Value,
    result: Result<UpdateOutcome, String>,
) {
    app.managed
        .in_flight_writes
        .remove(&(tenant.clone(), object_name.clone()));
    match result {
        Ok(UpdateOutcome {
            object,
            undo_snapshot,
            searchable_changed,
            success_message,
        }) => {
            let undo_available = !confirm_undo(app, undo_id, undo_snapshot).is_empty();
            set_cached_object(app, &tenant, &object_name, object);
            app.managed
                .failed_writes
                .remove(&(tenant.clone(), object_name.clone()));
            let mut message = if undo_available {
                success_message
            } else {
                success_message
                    .trim_end_matches(" Press ^Z to undo.")
                    .to_string()
            };
            if searchable_changed {
                // This flag only changes the managed schema. Full directory
                // indexing also requires repo.ds mapping/index work, which is
                // deliberately outside this managed-object editor slice.
                message.push_str(" Searchable only updates schema; repo.ds indexing is separate.");
            }
            app.push_toast(ToastKind::Success, message);
        }
        Err(error) => {
            if let Err(mark_error) = revert_failed_update(
                &mut app.managed,
                app.undo.as_mut(),
                &tenant,
                &object_name,
                undo_id,
                previous_object,
            ) {
                app.push_toast(
                    ToastKind::Error,
                    format!("Failed to expire undo for failed managed save: {mark_error}"),
                );
            }
            app.push_toast(
                ToastKind::Error,
                format!("Managed save failed: {object_name}: {error}"),
            );
        }
    }
}

pub fn request_latest_undo(app: &mut App) {
    let Some(tenant) = app.active_tenant() else {
        return;
    };
    let tenant_name = tenant.name.clone();
    let Some(undo_id) = latest_pending_managed_undo(app, &tenant_name) else {
        app.push_toast(ToastKind::Info, "No managed-object undo for this tenant");
        return;
    };

    if tenant.theme == TenantTheme::Production {
        app.prod_confirm.pending = Some(PendingProdAction::Managed(ProdAction::Undo(undo_id)));
        app.input_mode = InputMode::ProdConfirm;
    } else {
        execute_undo(app, undo_id, false);
    }
}

fn latest_pending_managed_undo(app: &App, tenant: &str) -> Option<UndoId> {
    app.undo
        .latest_pending(tenant, UndoExecutor::Managed)
        .map(|summary| summary.id)
}

pub fn execute_undo(app: &mut App, undo_id: UndoId, confirmed_prod: bool) {
    let entry = match app.undo.load(undo_id) {
        Ok(entry) => entry,
        Err(error) => {
            app.push_toast(ToastKind::Error, format!("Undo failed: {error}"));
            return;
        }
    };
    if entry.status != EntryStatus::Pending {
        app.push_toast(ToastKind::Info, "Undo entry is no longer pending");
        return;
    }
    if entry.op.is_none() || entry.capability == Capability::Irreversible {
        app.push_toast(ToastKind::Warning, "This change cannot be undone");
        return;
    }
    if !entry
        .op
        .as_ref()
        .is_some_and(|op| op.executor() == UndoExecutor::Managed)
    {
        app.push_toast(ToastKind::Info, "Undo entry is not a managed-object change");
        return;
    }

    let event_tenant = entry.tenant.clone();
    let tx = app.events.tx.clone();
    tokio::spawn(async move {
        let result = apply_undo_entry(entry, confirmed_prod).await;
        let _ = tx.send(AppEvent::Managed(Event::UndoResult {
            undo_id,
            tenant: event_tenant,
            result,
        }));
    });
}

async fn apply_undo_entry(
    entry: UndoEntry,
    confirmed_prod: bool,
) -> Result<UndoOutcome, UndoFailure> {
    let op = entry
        .op
        .clone()
        .ok_or_else(|| UndoFailure::Failed("undo entry has no operation".into()))?;
    let expected_current = match entry.conflict_check {
        ConflictCheck::ContentEqualsAfter { body }
        | ConflictCheck::ContentEqualsBefore { body } => body,
        _ => {
            return Err(UndoFailure::Failed(
                "managed-object undo has no content snapshot".into(),
            ));
        }
    };

    let outcome = match op {
        UndoOp::ManagedObjectReplace {
            tenant,
            object_name,
            body,
        } => {
            let object = replace_object_with_snapshot(
                &tenant,
                &object_name,
                &expected_current,
                &body,
                confirmed_prod,
            )
            .await
            .map_err(undo_failure)?;
            UndoOutcome {
                description: entry.description,
                object: Some((object_name, object)),
                doc: None,
                mapping_commands: Ok(Vec::new()),
            }
        }
        UndoOp::ManagedConfigReplace { tenant, body } => {
            let live = crate::managed::api::get_managed(&tenant)
                .await
                .map_err(undo_failure)?;
            if !write_base_matches(&expected_current, &live, WriteAttempt::First) {
                return Err(UndoFailure::Conflict(
                    "managed config changed since the write; refresh and retry".into(),
                ));
            }
            let expect = [crate::managed::api::ConfigConfirm::DocumentEquals(
                body.clone(),
            )];
            let confirmed = crate::managed::api::replace_managed_readback(
                &tenant,
                &live,
                body,
                &expect,
                confirmed_prod,
            )
            .await
            .map_err(undo_failure)?;
            let before = super::verify::object_names(&live);
            let after = super::verify::object_names(&confirmed.doc);
            let removed: Vec<_> = before.difference(&after).map(String::as_str).collect();
            UndoOutcome {
                description: entry.description,
                object: None,
                doc: Some(confirmed.doc),
                mapping_commands: deleted_object_mapping_commands(&tenant, &removed).await,
            }
        }
        _ => {
            return Err(UndoFailure::Failed(
                "undo entry is not a managed-object operation".into(),
            ));
        }
    };
    Ok(outcome)
}

fn undo_failure(error: crate::Error) -> UndoFailure {
    match error {
        crate::Error::Config(message) if message.contains("changed since") => {
            UndoFailure::Conflict(message)
        }
        other => UndoFailure::Failed(other.to_string()),
    }
}

pub fn apply_undo_result(
    app: &mut App,
    undo_id: UndoId,
    tenant: String,
    result: Result<UndoOutcome, UndoFailure>,
) {
    match result {
        Ok(UndoOutcome {
            description,
            object,
            doc,
            mapping_commands,
        }) => {
            if let Err(error) = app.undo.mark_applied(undo_id, EntryStatus::AppliedSuccess) {
                app.push_toast(
                    ToastKind::Error,
                    format!("Undo applied but log update failed: {error}"),
                );
            }
            if let Some((object_name, object)) = object {
                set_cached_object(app, &tenant, &object_name, object);
                app.managed
                    .failed_writes
                    .remove(&(tenant.clone(), object_name));
            }
            if let Some(doc) = doc {
                app.managed
                    .data
                    .insert(tenant.clone(), LoadState::Loaded(doc));
            }
            app.push_toast(ToastKind::Success, format!("Undone: {description}"));
            report_object_mapping_commands(app, &tenant, mapping_commands);
        }
        Err(UndoFailure::Conflict(message)) => {
            if let Err(error) = app.undo.mark_applied(undo_id, EntryStatus::AppliedConflict) {
                app.push_toast(
                    ToastKind::Error,
                    format!("Undo conflict log update failed: {error}"),
                );
            }
            app.push_toast(ToastKind::Warning, format!("Undo conflict: {message}"));
        }
        Err(UndoFailure::Failed(message)) => {
            if let Err(error) = app.undo.mark_applied(undo_id, EntryStatus::AppliedFailure) {
                app.push_toast(
                    ToastKind::Error,
                    format!("Undo failure log update failed: {error}"),
                );
            }
            app.push_toast(ToastKind::Error, format!("Undo failed: {message}"));
        }
    }
}

pub(crate) fn set_cached_object(app: &mut App, tenant: &str, object_name: &str, object: Value) {
    if let Err(error) = set_cached_object_in_state(&mut app.managed, tenant, object_name, object) {
        tracing::warn!("failed to update managed cache for {object_name}: {error}");
    }
}

fn set_cached_object_in_state(
    managed: &mut State,
    tenant: &str,
    object_name: &str,
    object: Value,
) -> crate::Result<()> {
    if let Some(LoadState::Loaded(doc)) = managed.data.get_mut(tenant) {
        crate::managed::api::replace_object(doc, object_name, object)?;
    }
    Ok(())
}

fn revert_failed_update(
    managed: &mut State,
    undo: &mut dyn crate::undo::UndoLog,
    tenant: &str,
    object_name: &str,
    undo_id: UndoId,
    previous_object: Value,
) -> crate::Result<()> {
    if let Err(error) = set_cached_object_in_state(managed, tenant, object_name, previous_object) {
        tracing::warn!("failed to restore managed cache for {object_name}: {error}");
    }
    managed
        .failed_writes
        .insert((tenant.to_string(), object_name.to_string()));
    undo.mark_applied(undo_id, EntryStatus::Expired)
}

#[derive(Debug)]
pub struct FieldEditApplied {
    pub object: Value,
    pub field_key: String,
    pub searchable_changed: bool,
    pub renamed: bool,
}

#[derive(Debug)]
pub struct AddFieldApplied {
    pub object: Value,
    pub field_key: String,
    pub searchable_changed: bool,
}

// ── Allowed-value constraints ────────────────────────────────────────────

/// A node's declared type: the string itself, or the one non-null member of a
/// nullable `["<type>", "null"]` (what `field add --nullable` writes), so the
/// enum and default editors treat a nullable field as its base type.
fn declared_kind(node: &Value) -> Option<&str> {
    match node.get("type")? {
        Value::String(kind) => Some(kind),
        Value::Array(kinds) if kinds.iter().any(|kind| kind.as_str() == Some("null")) => {
            let mut bases = kinds
                .iter()
                .filter_map(Value::as_str)
                .filter(|kind| *kind != "null");
            match (bases.next(), bases.next()) {
                (Some(base), None) => Some(base),
                _ => None,
            }
        }
        _ => None,
    }
}

/// Returns the node which owns an enum constraint and its declared type.
///
/// Scalars store it on the property; arrays store it on `items`. Keeping that
/// distinction here prevents readers and writers from drifting apart.
fn enum_target(property: &Value) -> Result<(&Value, &str), String> {
    if crate::managed::state::is_relationship_property(property) {
        return Err("enum constraints are not supported for type 'relationship'".into());
    }
    let target = match declared_kind(property) {
        Some("string" | "number" | "integer") => property,
        Some("array") => property.get("items").ok_or_else(|| {
            "enum constraints are not supported for array items of missing type".to_string()
        })?,
        Some(kind) => {
            return Err(format!(
                "enum constraints are not supported for type '{kind}'"
            ));
        }
        None => {
            return Err("enum constraints are not supported for a property with no type".into());
        }
    };
    let kind = declared_kind(target).unwrap_or("missing");
    if matches!(kind, "string" | "number" | "integer") {
        Ok((target, kind))
    } else {
        Err(format!(
            "enum constraints are not supported for type '{kind}'"
        ))
    }
}

/// Whether a property can carry an allowed-value constraint.
///
/// Scalars own the constraint directly; arrays carry it on scalar `items`.
/// Relationships and booleans are deliberately excluded.
pub fn enum_constraint_eligible(property: &Value) -> bool {
    enum_target(property).is_ok()
}

/// Whether a property's kind takes a `default` this tool can write.
///
/// Object and object-array defaults are refused, not merely unvalidated: how IDM
/// applies one is unmeasured, and a default the server accepts but cannot apply
/// costs the whole object (see [`default_error`]).
pub fn default_eligible(property: &Value) -> bool {
    let scalar =
        |kind: Option<&str>| matches!(kind, Some("string" | "boolean" | "number" | "integer"));
    match declared_kind(property) {
        Some("array") => scalar(property.pointer("/items/type").and_then(Value::as_str)),
        kind => scalar(kind),
    }
}

/// Whether a field type offered by the scalar-field form takes a default.
pub fn scalar_type_supports_default(field_type: ScalarFieldType) -> bool {
    !matches!(
        field_type,
        ScalarFieldType::Object | ScalarFieldType::ObjectArray
    )
}

/// Whether a field type offered by the scalar-field form supports a constraint.
pub fn scalar_type_supports_enum(field_type: ScalarFieldType) -> bool {
    matches!(
        field_type,
        ScalarFieldType::String | ScalarFieldType::Number | ScalarFieldType::StringArray
    )
}

fn enum_target_mut(property: &mut Value) -> Result<(&mut Value, String), String> {
    let kind = enum_target(property)?.1.to_string();
    let target = if declared_kind(property) == Some("array") {
        property.get_mut("items").ok_or_else(|| {
            "enum constraints are not supported for array items of missing type".to_string()
        })?
    } else {
        property
    };
    Ok((target, kind))
}

/// The property's current allowed-value constraint, if it has one.
pub fn property_enum(property: &Value) -> Option<EnumSpec> {
    let (target, _) = enum_target(property).ok()?;
    let values = target.get("enum")?.as_array()?;
    let titles = target
        .pointer("/options/enum_titles")
        .and_then(Value::as_array);
    let values = values
        .iter()
        .enumerate()
        .map(|(index, value)| EnumValue {
            value: enum_value_text(value),
            title: titles
                .and_then(|titles| titles.get(index))
                .and_then(Value::as_str)
                .map(str::to_string),
        })
        .collect();
    Some(EnumSpec { values })
}

/// Renders the property's stored default in the grammar accepted by
/// [`coerce_default_value`].
///
/// Total on purpose: a stored default we did not write must remain visible
/// rather than being silently dropped when the edit form is saved.
pub fn property_default(property: &Value) -> Option<String> {
    let value = property.get("default")?;
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Array(_) => Some(serde_json::to_string(value).unwrap_or_else(|_| value.to_string())),
        other => Some(other.to_string()),
    }
}

/// Renders one stored allowed value as the text the item grammar uses.
///
/// Total on purpose: a constraint holding a value we didn't write — a boolean,
/// say — must still be reported, not silently dropped from the set.
fn enum_value_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn coerce_enum_value(value: &str, kind: &str) -> Result<Value, String> {
    match kind {
        "string" => Ok(Value::String(value.to_string())),
        "number" | "integer" => coerce_number_value(value, kind)
            .ok_or_else(|| format!("enum value '{value}' is not a valid {kind}")),
        _ => Err(format!(
            "enum constraints are not supported for type '{kind}'"
        )),
    }
}

/// Parses JSON-schema numeric text while preserving integer JSON values.
fn coerce_number_value(value: &str, kind: &str) -> Option<Value> {
    match kind {
        // Whole numbers stay integers, however they were typed. Two reasons, and
        // the second one now has teeth: a `number` enum written as `[1.0]` risks
        // never matching a record holding `1` if IDM's policy compares the boxed
        // JSON values rather than their numeric value; and the server itself
        // normalises `1.0` to `1` on the way in, so emitting the float form means
        // never reading our own bytes back. Since `replace_managed_confirmed`
        // now compares written content against the stored document to detect a
        // lost write, a value that can't round-trip would look exactly like a
        // write the tenant dropped — six retries, then a spurious failure on a
        // write that actually succeeded.
        "number" => value
            .parse::<i64>()
            .map(|number| Value::Number(number.into()))
            .ok()
            .or_else(|| {
                let number = value
                    .parse::<f64>()
                    .ok()
                    .filter(|number| number.is_finite())?;
                if number.fract() == 0.0 && number.abs() < 9.007_199_254_740_992e15 {
                    return Some(Value::Number((number as i64).into()));
                }
                serde_json::Number::from_f64(number).map(Value::Number)
            }),
        "integer" => value
            .parse::<i64>()
            .ok()
            .map(serde_json::Number::from)
            .map(Value::Number),
        _ => None,
    }
}

fn default_error(kind: &str, detail: impl std::fmt::Display) -> String {
    format!(
        "default for property type '{kind}' {detail}; the server accepts a mismatch with 200 and the object then 404s forever"
    )
}

fn coerce_default_value(raw: &str, property: &Value) -> Result<Value, String> {
    let kind = declared_kind(property).unwrap_or("missing");
    let item_kind = property.pointer("/items/type").and_then(Value::as_str);
    if kind == "object" || (kind == "array" && item_kind == Some("object")) {
        return Err(format!(
            "a default for an {} field is not offered: how IDM applies one is unmeasured, and a default it accepts but cannot apply makes the object 404",
            if kind == "object" {
                "object"
            } else {
                "object[]"
            }
        ));
    }
    match kind {
        "string" => Ok(Value::String(raw.to_string())),
        "boolean" => match raw {
            "true" => Ok(Value::Bool(true)),
            "false" => Ok(Value::Bool(false)),
            _ => Err(default_error(kind, "must be exactly true or false")),
        },
        "number" | "integer" => coerce_number_value(raw, kind)
            .ok_or_else(|| default_error(kind, format_args!("value '{raw}' is not numeric"))),
        "array" => {
            let value = serde_json::from_str::<Value>(raw)
                .map_err(|_| default_error(kind, "must be a JSON array"))?;
            let values = value
                .as_array()
                .ok_or_else(|| default_error(kind, "must be a JSON array"))?;
            let item_kind = property
                .pointer("/items/type")
                .and_then(Value::as_str)
                .ok_or_else(|| default_error(kind, "has items with no supported type"))?;
            if values
                .iter()
                .all(|value| matches_property_type(value, item_kind))
            {
                Ok(value)
            } else {
                Err(default_error(
                    kind,
                    format_args!("contains an element that is not a {item_kind}"),
                ))
            }
        }
        _ => Err(default_error(kind, "is not supported")),
    }
}

fn matches_property_type(value: &Value, kind: &str) -> bool {
    match kind {
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "number" | "integer" => value.is_number(),
        _ => false,
    }
}

fn validate_default_enum(property: &Value, value: &Value) -> Result<(), String> {
    let kind = declared_kind(property).unwrap_or("missing");
    let permitted = if kind == "array" {
        property.pointer("/items/enum")
    } else {
        property.get("enum")
    };
    let Some(permitted) = permitted.and_then(Value::as_array) else {
        return Ok(());
    };
    let values = if kind == "array" {
        value
            .as_array()
            .ok_or_else(|| default_error(kind, "must be an array"))?
    } else {
        std::slice::from_ref(value)
    };
    if values.iter().all(|value| permitted.contains(value)) {
        return Ok(());
    }
    let permitted = permitted
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    // Deliberately not [`default_error`]: this one doesn't 404 the object. The
    // config write and the runtime are both fine — the default is simply applied
    // before policy runs, so every create fails validation instead.
    Err(format!(
        "default {value} is outside the allowed values [{permitted}]; every record create would fail VALID_ENUM_VALUE"
    ))
}

fn apply_default_change(property: &mut Value, change: &DefaultChange) -> Result<(), String> {
    match change {
        DefaultChange::Unchanged => {}
        DefaultChange::Set(raw) => {
            let value = coerce_default_value(raw, property)?;
            validate_default_enum(property, &value)?;
            property
                .as_object_mut()
                .ok_or_else(|| "property is not object-valued".to_string())?
                .insert("default".into(), value);
        }
        DefaultChange::Clear => {
            property
                .as_object_mut()
                .ok_or_else(|| "property is not object-valued".to_string())?
                .remove("default");
        }
    }
    Ok(())
}

/// The form a value takes once written, for comparing one constraint to another.
///
/// Falls back to the raw text when the value can't be coerced to the declared
/// type. A value that won't round-trip is still a value the constraint allows,
/// and [`removed_enum_values`] guards a destructive change — it has to count
/// what it can't parse rather than quietly treat it as absent.
fn comparable_enum_value(value: &str, kind: &str) -> String {
    coerce_enum_value(value, kind)
        .as_ref()
        .map_or_else(|_| value.to_string(), enum_value_text)
}

/// Values the current constraint allows that `change` would drop.
///
/// Empty for a widening change, for `Clear`, and when no current constraint
/// exists. Numeric values are compared after coercion, so `1` and `01` match.
pub fn removed_enum_values(property: &Value, change: &EnumChange) -> Vec<String> {
    let EnumChange::Set(new) = change else {
        return Vec::new();
    };
    let Ok((_, kind)) = enum_target(property) else {
        return Vec::new();
    };
    let Some(current) = property_enum(property) else {
        return Vec::new();
    };
    let replacement = new
        .values
        .iter()
        .map(|item| comparable_enum_value(&item.value, kind))
        .collect::<std::collections::HashSet<_>>();
    current
        .values
        .iter()
        .filter(|item| !replacement.contains(&comparable_enum_value(&item.value, kind)))
        .map(|item| item.value.clone())
        .collect()
}

fn apply_enum_change(property: &mut Value, change: &EnumChange) -> Result<(), String> {
    if matches!(change, EnumChange::Unchanged) {
        return Ok(());
    }
    let (target, kind) = enum_target_mut(property)?;
    let target_map = target
        .as_object_mut()
        .ok_or_else(|| "enum target is not object-valued".to_string())?;
    match change {
        EnumChange::Unchanged => {}
        EnumChange::Set(spec) => {
            let values = spec
                .values
                .iter()
                .map(|item| coerce_enum_value(&item.value, &kind))
                .collect::<Result<Vec<_>, _>>()?;
            target_map.insert("enum".into(), Value::Array(values));
            if spec.values.iter().any(|item| item.title.is_some()) {
                let titles = spec
                    .values
                    .iter()
                    .map(|item| item.title.clone().unwrap_or_else(|| item.value.clone()))
                    .map(Value::String)
                    .collect();
                target_map
                    .entry("options")
                    .or_insert_with(|| Value::Object(serde_json::Map::new()))
                    .as_object_mut()
                    .ok_or_else(|| "enum options is not object-valued".to_string())?
                    .insert("enum_titles".into(), Value::Array(titles));
            } else if let Some(options) =
                target_map.get_mut("options").and_then(Value::as_object_mut)
            {
                options.remove("enum_titles");
                if options.is_empty() {
                    target_map.remove("options");
                }
            }
        }
        EnumChange::Clear => {
            target_map.remove("enum");
            if let Some(options) = target_map.get_mut("options").and_then(Value::as_object_mut) {
                options.remove("enum_titles");
                if options.is_empty() {
                    target_map.remove("options");
                }
            }
        }
    }
    Ok(())
}

/// Applies an optional attribute edit to one managed property.
pub fn apply_field_edit(
    object_def: &Value,
    field_key: &str,
    spec: &FieldEditSpec,
) -> Result<FieldEditApplied, String> {
    let mut object = object_def.clone();
    let mut property = crate::managed::state::properties(object_def)
        .and_then(|properties| properties.get(field_key))
        .cloned()
        .ok_or_else(|| format!("field '{field_key}' no longer exists"))?;
    let removed = removed_enum_values(&property, &spec.enum_change);
    if !removed.is_empty() && !spec.allow_narrowing {
        // Deliberately names no affordance: each caller offers its own (the CLI
        // a flag, the TUI a confirm prompt) and should catch this before the
        // user sees it. This is the backstop for a caller that forgot.
        return Err(format!(
            "refusing to drop enum values {}: records still holding them will fail whole-record updates, so the change must be confirmed",
            removed.join(", ")
        ));
    }
    let caps =
        crate::managed::state::field_capability_for_property(object_def, field_key, &property);
    let property_map = property
        .as_object_mut()
        .ok_or_else(|| format!("field '{field_key}' is not an object-valued property"))?;

    if caps.can_edit_attr(FieldAttr::Title)
        && let Some(title) = &spec.title
    {
        set_optional_string(property_map, "title", title);
    }
    if caps.can_edit_attr(FieldAttr::Description)
        && let Some(description) = &spec.description
    {
        set_optional_string(property_map, "description", description);
    }
    if caps.can_edit_attr(FieldAttr::Searchable)
        && let Some(searchable) = spec.searchable
    {
        property_map.insert("searchable".into(), Value::Bool(searchable));
    }
    if caps.can_edit_attr(FieldAttr::Viewable)
        && let Some(viewable) = spec.viewable
    {
        property_map.insert("viewable".into(), Value::Bool(viewable));
    }
    if caps.can_edit_attr(FieldAttr::UserEditable)
        && let Some(user_editable) = spec.user_editable
    {
        property_map.insert("userEditable".into(), Value::Bool(user_editable));
    }

    apply_enum_change(&mut property, &spec.enum_change)?;
    // Whatever default survives this edit has to sit inside the surviving
    // constraint. When the same command supplies one, `apply_default_change`
    // has already checked it against the post-edit `enum`; only an untouched
    // stored default still needs checking, and only if the constraint moved.
    let default_edited = caps.can_edit_attr(FieldAttr::Default)
        && !matches!(spec.default_change, DefaultChange::Unchanged);
    if default_edited {
        apply_default_change(&mut property, &spec.default_change)?;
    } else if !matches!(spec.enum_change, EnumChange::Unchanged)
        && let Some(default) = property.get("default")
    {
        validate_default_enum(&property, default)?;
    }

    let new_field_key = if caps.rename_key {
        match &spec.new_key {
            Some(new_key) => {
                crate::managed::state::normalize_new_property_key(object_def, new_key)?
            }
            None => field_key.to_string(),
        }
    } else {
        field_key.to_string()
    };
    if !caps.rename_key && new_field_key != field_key {
        return Err("This field key cannot be renamed".into());
    }
    if caps.rename_key && crate::managed::state::is_relationship_property(&property) {
        return Err(
            "Relationship keys cannot be renamed; delete and recreate the relationship".into(),
        );
    }

    upsert_property(&mut object, field_key, &new_field_key, property)?;

    if caps.can_edit_attr(FieldAttr::Required)
        && let Some(required) = spec.required
    {
        set_required(&mut object, &new_field_key, required)?;
    }
    let searchable_changed = spec.searchable.is_some_and(|searchable| {
        crate::managed::state::properties(object_def)
            .and_then(|properties| properties.get(field_key))
            .and_then(|property| property.get("searchable"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
            != searchable
    });

    Ok(FieldEditApplied {
        object,
        renamed: new_field_key != field_key,
        field_key: new_field_key,
        searchable_changed,
    })
}

/// Adds a scalar managed property to an object definition.
pub fn apply_add_field(object_def: &Value, spec: &AddFieldSpec) -> Result<AddFieldApplied, String> {
    let mut object = object_def.clone();
    let field_key = crate::managed::state::normalize_new_property_key(object_def, &spec.key)?;
    ensure_property_available(&object, &field_key, None)?;

    let mut property = match spec.field_type {
        ScalarFieldType::String => json!({"type": "string"}),
        ScalarFieldType::Boolean => json!({"type": "boolean"}),
        ScalarFieldType::Number => json!({"type": "number"}),
        ScalarFieldType::StringArray => json!({"type": "array", "items": {"type": "string"}}),
        ScalarFieldType::Object => json!({"type": "object"}),
        ScalarFieldType::ObjectArray => json!({"type": "array", "items": {"type": "object"}}),
    };
    let property_map = property
        .as_object_mut()
        .ok_or_else(|| "new scalar property is not object-valued".to_string())?;
    if let Some(title) = &spec.title {
        set_optional_string(property_map, "title", title);
    }
    if let Some(description) = &spec.description {
        set_optional_string(property_map, "description", description);
    }
    property_map.insert("searchable".into(), Value::Bool(spec.searchable));
    property_map.insert("viewable".into(), Value::Bool(spec.viewable));
    property_map.insert("userEditable".into(), Value::Bool(spec.user_editable));
    if let Some(enum_values) = &spec.enum_values {
        apply_enum_change(&mut property, &EnumChange::Set(enum_values.clone()))?;
    }
    if let Some(default_value) = &spec.default_value {
        apply_default_change(&mut property, &DefaultChange::Set(default_value.clone()))?;
    }

    // Last, so the enum and default above saw the plain `type` they key on.
    if spec.nullable {
        let kind = property["type"].take();
        property["type"] = json!([kind, "null"]);
    }

    insert_new_property(&mut object, &field_key, property, spec.required)?;
    if let Some(after) = &spec.after {
        move_order_key_after(&mut object, &field_key, after)?;
    }
    Ok(AddFieldApplied {
        object,
        field_key,
        searchable_changed: spec.searchable,
    })
}

/// Adds one supported lifecycle hook unless it is already present.
pub fn apply_add_hook(object_def: &Value, object_name: &str, event: &str) -> Result<Value, String> {
    if !crate::managed::state::HOOK_EVENTS.contains(&event) {
        return Err(format!("unsupported managed lifecycle hook '{event}'"));
    }
    let mut object = object_def.clone();
    let object_map = object
        .as_object_mut()
        .ok_or_else(|| format!("managed object '{object_name}' is not object-valued"))?;
    if object_map.contains_key(event) {
        return Ok(object);
    }
    object_map.insert(
        event.to_string(),
        json!({
            "type": "text/javascript",
            "source": format!("// {event} for {object_name}\n"),
        }),
    );
    Ok(object)
}

/// Removes a lifecycle hook from an object definition. Unlike `apply_add_hook`
/// an absent hook is an error, not a no-op: a delete that found nothing to
/// delete should not report success.
pub fn apply_delete_hook(
    object_def: &Value,
    object_name: &str,
    event: &str,
) -> Result<Value, String> {
    if !crate::managed::state::HOOK_EVENTS.contains(&event) {
        return Err(format!("unsupported managed lifecycle hook '{event}'"));
    }
    let mut object = object_def.clone();
    let object_map = object
        .as_object_mut()
        .ok_or_else(|| format!("managed object '{object_name}' is not object-valued"))?;
    object_map
        .remove(event)
        .ok_or_else(|| format!("{object_name} has no {event} hook"))?;
    Ok(object)
}

/// Deletes a managed property from an object definition.
pub fn apply_delete_field(
    object_def: &Value,
    field_key: &str,
    _spec: &DeleteFieldSpec,
) -> Result<Value, String> {
    let mut object = object_def.clone();
    let property = properties_mut(&mut object)?
        .remove(field_key)
        .ok_or_else(|| format!("field '{field_key}' no longer exists"))?;
    let caps =
        crate::managed::state::field_capability_for_property(object_def, field_key, &property);
    if !caps.delete {
        return Err("Standard fields cannot be deleted".into());
    }
    remove_order_key(&mut object, field_key)?;
    set_required(&mut object, field_key, false)?;
    Ok(object)
}

/// Renames a managed property and keeps its schema references in sync.
pub fn apply_rename_field(
    object_def: &Value,
    old_key: &str,
    spec: &RenameFieldSpec,
) -> Result<Value, String> {
    if spec.new_key.trim() != spec.new_key {
        return Err("Property key cannot have leading or trailing whitespace".into());
    }
    crate::managed::state::validate_property_key(&spec.new_key)?;

    let mut object = object_def.clone();
    ensure_property_available(&object, &spec.new_key, Some(old_key))?;
    if spec.new_key == old_key {
        return Ok(object);
    }
    // The capability gate lives here, not only in the TUI, so `managed field
    // rename` cannot reach a rename the tab refuses.
    let property = object
        .pointer("/schema/properties")
        .and_then(|properties| properties.get(old_key))
        .ok_or_else(|| format!("field '{old_key}' no longer exists"))?;
    let caps = crate::managed::state::field_capability_for_property(object_def, old_key, property);
    if !caps.rename_key {
        return Err(crate::managed::state::rename_refusal(property).into());
    }

    let properties = properties_mut(&mut object)?;
    let previous = std::mem::take(properties);
    let mut renamed = false;
    for (key, property) in previous {
        if key == old_key {
            properties.insert(spec.new_key.clone(), property);
            renamed = true;
        } else {
            properties.insert(key, property);
        }
    }
    if !renamed {
        return Err(format!("field '{old_key}' no longer exists"));
    }

    replace_key_in_array(&mut object, "/schema/order", old_key, &spec.new_key);
    replace_key_in_array(&mut object, "/schema/required", old_key, &spec.new_key);
    Ok(object)
}

fn replace_key_in_array(object: &mut Value, pointer: &str, old_key: &str, new_key: &str) {
    let Some(values) = object.pointer_mut(pointer).and_then(Value::as_array_mut) else {
        return;
    };
    for value in values {
        if value.as_str() == Some(old_key) {
            *value = Value::String(new_key.to_string());
        }
    }
}

fn set_optional_string(map: &mut serde_json::Map<String, Value>, key: &str, value: &str) {
    if value.is_empty() {
        map.remove(key);
    } else {
        map.insert(key.into(), Value::String(value.to_string()));
    }
}

fn insert_new_property(
    object: &mut Value,
    field_key: &str,
    property: Value,
    required: bool,
) -> Result<(), String> {
    ensure_property_available(object, field_key, None)?;
    properties_mut(object)?.insert(field_key.to_string(), property);
    append_order_key(object, field_key)?;
    set_required(object, field_key, required)?;
    Ok(())
}

fn upsert_property(
    object: &mut Value,
    old_key: &str,
    new_key: &str,
    property: Value,
) -> Result<(), String> {
    ensure_property_available(object, new_key, Some(old_key))?;
    let properties = properties_mut(object)?;
    if old_key == new_key {
        properties.insert(old_key.to_string(), property);
        return Ok(());
    }
    properties.remove(old_key);
    properties.insert(new_key.to_string(), property);
    rename_order_key(object, old_key, new_key)?;
    rename_required_key(object, old_key, new_key)?;
    Ok(())
}

fn ensure_property_available(
    object: &Value,
    field_key: &str,
    current_key: Option<&str>,
) -> Result<(), String> {
    let Some(properties) = crate::managed::state::properties(object) else {
        return Ok(());
    };
    if properties.contains_key(field_key) && current_key != Some(field_key) {
        return Err(format!("field '{field_key}' already exists"));
    }
    Ok(())
}

fn properties_mut(object: &mut Value) -> Result<&mut serde_json::Map<String, Value>, String> {
    let schema = schema_mut(object)?;
    schema
        .entry("properties".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()))
        .as_object_mut()
        .ok_or_else(|| "managed object has no schema.properties map".to_string())
}

fn schema_mut(object: &mut Value) -> Result<&mut serde_json::Map<String, Value>, String> {
    let map = object
        .as_object_mut()
        .ok_or_else(|| "managed object is not an object".to_string())?;
    map.entry("schema".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()))
        .as_object_mut()
        .ok_or_else(|| "managed object has no schema object".to_string())
}

fn append_order_key(object: &mut Value, field_key: &str) -> Result<(), String> {
    let schema = schema_mut(object)?;
    let order_value = schema
        .entry("order".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let order = order_value
        .as_array_mut()
        .ok_or_else(|| "schema.order is not an array".to_string())?;
    if !order.iter().any(|value| value.as_str() == Some(field_key)) {
        order.push(Value::String(field_key.to_string()));
    }
    Ok(())
}

/// Moves `field_key` to sit right after `after` in `schema.order`. `after`
/// must be a declared property and already listed in the order.
fn move_order_key_after(object: &mut Value, field_key: &str, after: &str) -> Result<(), String> {
    if after == field_key {
        return Err(format!(
            "--after cannot name the new field '{field_key}' itself"
        ));
    }
    if crate::managed::state::properties(object).is_none_or(|p| !p.contains_key(after)) {
        return Err(format!(
            "--after '{after}' is not a property of this object"
        ));
    }
    let order = schema_mut(object)?
        .get_mut("order")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "schema.order is not an array".to_string())?;
    order.retain(|value| value.as_str() != Some(field_key));
    let at = order
        .iter()
        .position(|value| value.as_str() == Some(after))
        .ok_or_else(|| format!("--after '{after}' is not listed in schema.order"))?;
    order.insert(at + 1, Value::String(field_key.to_string()));
    Ok(())
}

fn rename_order_key(object: &mut Value, old_key: &str, new_key: &str) -> Result<(), String> {
    let schema = schema_mut(object)?;
    let order_value = schema
        .entry("order".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let order = order_value
        .as_array_mut()
        .ok_or_else(|| "schema.order is not an array".to_string())?;
    let mut replaced = false;
    for value in order.iter_mut() {
        if value.as_str() == Some(old_key) {
            *value = Value::String(new_key.to_string());
            replaced = true;
        }
    }
    order.retain(|value| value.as_str() != Some(old_key));
    if !replaced && !order.iter().any(|value| value.as_str() == Some(new_key)) {
        order.push(Value::String(new_key.to_string()));
    }
    dedupe_string_array(order);
    Ok(())
}

fn remove_order_key(object: &mut Value, field_key: &str) -> Result<(), String> {
    let Some(order) = object
        .pointer_mut("/schema/order")
        .and_then(Value::as_array_mut)
    else {
        return Ok(());
    };
    order.retain(|value| value.as_str() != Some(field_key));
    Ok(())
}

fn rename_required_key(object: &mut Value, old_key: &str, new_key: &str) -> Result<(), String> {
    let Some(required) = object
        .pointer_mut("/schema/required")
        .and_then(Value::as_array_mut)
    else {
        return Ok(());
    };
    for value in required.iter_mut() {
        if value.as_str() == Some(old_key) {
            *value = Value::String(new_key.to_string());
        }
    }
    required.retain(|value| value.as_str() != Some(old_key));
    dedupe_string_array(required);
    Ok(())
}

fn dedupe_string_array(values: &mut Vec<Value>) {
    let mut seen = std::collections::HashSet::new();
    values.retain(|value| match value.as_str() {
        Some(text) => seen.insert(text.to_string()),
        None => true,
    });
}

fn set_required(object: &mut Value, field_key: &str, required: bool) -> Result<(), String> {
    let schema = schema_mut(object)?;
    let required_value = schema
        .entry("required".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let required_array = required_value
        .as_array_mut()
        .ok_or_else(|| "schema.required is not an array".to_string())?;

    if required {
        if !required_array
            .iter()
            .any(|value| value.as_str() == Some(field_key))
        {
            required_array.push(Value::String(field_key.to_string()));
        }
    } else {
        required_array.retain(|value| value.as_str() != Some(field_key));
    }
    Ok(())
}

pub fn commit_edit(app: &mut App) {
    let Some(plan) = build_edit_field_plan(app) else {
        return;
    };
    submit_plan(app, plan);
}

pub fn commit_add_field(app: &mut App) {
    let Some(plan) = build_add_field_plan(app) else {
        return;
    };
    submit_plan(app, plan);
}

pub fn commit_add_hook(app: &mut App) {
    let Some(plan) = build_add_hook_plan(app) else {
        return;
    };
    submit_plan(app, plan);
}

pub fn commit_delete_field(app: &mut App) {
    let Some(plan) = build_delete_field_plan(app) else {
        return;
    };
    submit_plan(app, plan);
}

/// Submits the active property-key rename through the normal update pipeline.
pub fn commit_rename_field(app: &mut App) {
    let Some(plan) = build_rename_field_plan(app) else {
        return;
    };
    submit_plan(app, plan);
}

fn submit_plan(app: &mut App, plan: ObjectReplacePlan) {
    let is_prod = app
        .active_tenant()
        .is_some_and(|tenant| tenant.theme == TenantTheme::Production);
    if is_prod {
        app.prod_confirm.pending = Some(PendingProdAction::Managed(ProdAction::Update(Box::new(
            plan,
        ))));
        app.input_mode = InputMode::ProdConfirm;
        return;
    }
    execute_update_plan(app, plan, false);
}

pub fn cancel_active_draft(app: &mut App) {
    app.managed.clear_active_drafts();
    app.input_mode = InputMode::Normal;
}

pub fn advance_focus(edit: &mut FieldEditState, forward: bool) {
    edit.focused = if forward {
        edit.focused.next(
            edit.caps,
            enum_constraint_eligible(&edit.original_property),
            default_eligible(&edit.original_property),
        )
    } else {
        edit.focused.prev(
            edit.caps,
            enum_constraint_eligible(&edit.original_property),
            default_eligible(&edit.original_property),
        )
    };
}

pub fn advance_add_field_focus(draft: &mut AddFieldState, forward: bool) {
    draft.focused = if forward {
        draft
            .focused
            .next(draft.enum_eligible(), draft.default_eligible())
    } else {
        draft
            .focused
            .prev(draft.enum_eligible(), draft.default_eligible())
    };
}

/// Advances the rename draft's single focusable field.
pub fn advance_rename_field_focus(_draft: &mut RenameFieldState, _forward: bool) {}

pub fn execute_prod_action(app: &mut App, action: ProdAction) {
    match action {
        ProdAction::Update(plan) => execute_update_plan(app, *plan, true),
        ProdAction::RenameObject(request) => execute_rename_object(app, *request, true),
        ProdAction::DeleteObject(request) => execute_delete_object(app, *request, true),
        ProdAction::CreateObject(request) => execute_create_object(app, *request, true),
        ProdAction::WriteRelationship(request) => execute_relationship_write(app, *request, true),
        ProdAction::Undo(undo_id) => execute_undo(app, undo_id, true),
    }
}

pub fn resume_mode(app: &App, _action: &ProdAction) -> InputMode {
    crate::managed::screen::resume_mode_after_prod_cancel(app)
        .map(InputMode::Managed)
        .unwrap_or(InputMode::Normal)
}

pub fn describe_prod_action(_action: &ProdAction) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use crate::undo::{MemoryLog, UndoLog};
    use serde_json::json;

    use super::*;

    #[test]
    fn long_type_repair_hint_fits_the_toast() {
        use ratatui::{Terminal, backend::TestBackend};

        for (length, width) in [(50, 100), (125, 100)] {
            let name = format!("widget{}", "x".repeat(length - 6));
            let mut app = App::for_test(Vec::new(), crate::app::View::Managed);
            app.push_toast(
                ToastKind::Warning,
                object_mapping_leftover_toast(&empty_entry_repair_command("sandbox", &name, false)),
            );
            let mut terminal = Terminal::new(TestBackend::new(width, 24)).unwrap();
            terminal.draw(|f| crate::tui::toast::draw(f, &app)).unwrap();
            let rows: Vec<String> = terminal
                .backend()
                .buffer()
                .content
                .chunks(usize::from(width))
                .map(|row| row.iter().map(|cell| cell.symbol()).collect())
                .collect();
            let drawn: String = rows
                .iter()
                .filter_map(|row| row.split('│').nth(1))
                .flat_map(str::chars)
                .filter(|c| !c.is_whitespace())
                .collect();
            let command =
                format!("aicmanagedrelationshiprepair{name}--empty-entry--tenant=sandbox");
            assert!(drawn.contains(&command), "{}", rows.join("\n"));
        }
    }

    #[tokio::test]
    async fn history_undo_locates_the_full_scoped_repair_command_in_managed() {
        use crate::app::View;
        use crate::config::{Provenance, Tenant};
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        use ratatui::{Terminal, backend::TestBackend};
        use std::path::Path;

        let mut app = App::for_test(
            vec![Tenant {
                name: "sandbox".into(),
                base_url: "https://tenant.example.com".into(),
                theme: TenantTheme::Sandbox,
                sa_id: None,
                scopes: Vec::new(),
                provenance: Provenance::default(),
            }],
            View::Access,
        );
        // Deleting the last type must still leave the commands reachable.
        app.managed.data.insert(
            "sandbox".into(),
            LoadState::Loaded(json!({"_id": "managed", "objects": []})),
        );
        let name = format!("widget{}", "x".repeat(194));
        let project = "/home/operator/identity/configuration/projects/production";
        let command = empty_entry_repair_command_in_project(
            "sandbox",
            &name,
            false,
            Some(Path::new(project)),
        );
        let undo_id = app
            .undo
            .record_unconfirmed(config_undo_entry(
                "sandbox",
                &json!({"objects": []}),
                format!("Remove managed object {name}"),
            ))
            .unwrap();
        app.undo
            .confirm(undo_id, json!({"objects": [{"name": name}]}))
            .unwrap();
        app.handle_event(AppEvent::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::CONTROL,
        )))
        .await
        .unwrap();
        assert_eq!(app.input_mode, InputMode::UndoHistory);
        app.handle_event(AppEvent::Managed(Event::UndoResult {
            tenant: "sandbox".into(),
            undo_id,
            result: Ok(UndoOutcome {
                description: "Delete managed object".into(),
                object: None,
                doc: Some(json!({"objects": []})),
                mapping_commands: Ok(vec![command]),
            }),
        }))
        .await
        .unwrap();

        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        let mut render = |app: &App| {
            terminal.draw(|f| crate::app::draw::draw(f, app)).unwrap();
            terminal
                .backend()
                .buffer()
                .content
                .chunks(80)
                .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
                .collect::<Vec<_>>()
                .join("\n")
        };
        let history = render(&app);
        assert!(history.contains("Managed tab · / then Ctrl+P"), "{history}");
        for _ in 0..17 {
            app.handle_event(AppEvent::Tick).await.unwrap();
        }
        assert!(app.toasts.is_empty());
        app.handle_event(AppEvent::Key(KeyEvent::new(
            KeyCode::Esc,
            KeyModifiers::NONE,
        )))
        .await
        .unwrap();
        assert_eq!(app.active_view, View::Access);
        app.active_view = View::Managed;
        assert!(render(&app).contains("/ then Ctrl+P"));
        for key in [
            KeyEvent::new(KeyCode::Char('/'), KeyModifiers::NONE),
            KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL),
        ] {
            app.handle_event(AppEvent::Key(key)).await.unwrap();
        }
        assert_eq!(
            app.input_mode,
            InputMode::Managed(crate::managed::screen::Mode::RepairCommands)
        );
        let drawn = render(&app);
        let wrapped: String = drawn.chars().filter(|c| !c.is_whitespace()).collect();
        let expected = format!(
            "aicmanagedrelationshiprepair{name}--empty-entry--tenant=sandbox--project={project}"
        );
        assert!(wrapped.contains(&expected), "{drawn}");
    }

    #[tokio::test]
    async fn repair_commands_page_down_keeps_a_short_command_visible() {
        use crate::app::View;
        use crate::config::{Provenance, Tenant};
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        use ratatui::{Terminal, backend::TestBackend};

        let mut app = App::for_test(
            vec![Tenant {
                name: "sandbox".into(),
                base_url: "https://tenant.example.com".into(),
                theme: TenantTheme::Sandbox,
                sa_id: None,
                scopes: Vec::new(),
                provenance: Provenance::default(),
            }],
            View::Managed,
        );
        let command = empty_entry_repair_command_in_project("sandbox", "widget", false, None);
        app.managed
            .repair_commands
            .insert("sandbox".into(), vec![command.clone()]);
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        for key in [
            KeyEvent::new(KeyCode::Char('/'), KeyModifiers::NONE),
            KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL),
            KeyEvent::new(KeyCode::PageDown, KeyModifiers::NONE),
        ] {
            app.handle_event(AppEvent::Key(key)).await.unwrap();
            terminal.draw(|f| crate::app::draw::draw(f, &app)).unwrap();
        }
        assert_eq!(app.managed.repair_scroll.get(), 0);
        let drawn: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(drawn.contains(&command), "{drawn}");
    }

    fn custom_object(required: bool) -> Value {
        let required_value = if required {
            json!(["custom_code"])
        } else {
            json!([])
        };
        let object = json!({
            "name": "alpha_user",
            "type": "Managed Object",
            "meta": {},
            "schema": {
                "properties": {
                    "custom_code": {
                        "title": "Old",
                        "description": "Old desc",
                        "type": "string",
                        "searchable": false,
                        "viewable": true,
                        "userEditable": false
                    }
                },
                "required": required_value,
                "order": ["custom_code"]
            }
        });
        object
    }

    fn add_field_spec(key: &str) -> AddFieldSpec {
        AddFieldSpec {
            key: key.into(),
            field_type: ScalarFieldType::String,
            title: Some(String::new()),
            description: Some(String::new()),
            required: false,
            searchable: false,
            viewable: true,
            user_editable: true,
            enum_values: None,
            default_value: None,
            nullable: false,
            after: None,
        }
    }

    fn widget() -> Value {
        json!({
            "name": "custom_widget",
            "schema": {
                "properties": {"a": {"type": "string"}, "b": {"type": "string"}},
                "required": [],
                "order": ["a", "b"]
            }
        })
    }

    #[test]
    fn object_fields_refuse_a_default_on_add_and_on_edit() {
        // `[]` is the discriminating object[] case: element validation is
        // vacuous over it, so it slipped through before the refusal existed.
        for (field_type, nullable, raw) in [
            (ScalarFieldType::Object, false, "{}"),
            (ScalarFieldType::Object, true, "{}"),
            (ScalarFieldType::ObjectArray, false, "[{}]"),
            (ScalarFieldType::ObjectArray, false, "[]"),
        ] {
            let spec = AddFieldSpec {
                field_type,
                nullable,
                default_value: Some(raw.into()),
                ..add_field_spec("details")
            };
            let error = apply_add_field(&widget(), &spec).map(|_| ()).unwrap_err();
            assert!(
                error.contains("is not offered"),
                "{field_type:?} {raw}: {error}"
            );
            assert!(!scalar_type_supports_default(field_type));
        }

        let added = apply_add_field(
            &widget(),
            &AddFieldSpec {
                field_type: ScalarFieldType::Object,
                ..add_field_spec("details")
            },
        )
        .unwrap()
        .object;
        let property = &added["schema"]["properties"]["details"];
        assert!(!default_eligible(property));
        let edit = FieldEditSpec {
            default_change: DefaultChange::Set("{}".into()),
            ..FieldEditSpec::default()
        };
        let error = apply_field_edit(&added, "details", &edit)
            .map(|_| ())
            .unwrap_err();
        assert!(error.contains("is not offered"), "{error}");
    }

    #[test]
    fn default_eligibility_accepts_scalar_and_scalar_array_kinds_only() {
        for property in [
            json!({"type": "string"}),
            json!({"type": ["boolean", "null"]}),
            json!({"type": "integer"}),
            json!({"type": "array", "items": {"type": "number"}}),
        ] {
            assert!(default_eligible(&property), "{property}");
        }
        for property in [
            json!({"type": "object"}),
            json!({"type": ["object", "null"]}),
            json!({"type": "array", "items": {"type": "object"}}),
            json!({"type": "array"}),
            json!({"type": "relationship"}),
        ] {
            assert!(!default_eligible(&property), "{property}");
        }
    }

    #[test]
    fn add_field_writes_object_types_nullable_and_order_position() {
        let add = |spec: AddFieldSpec| apply_add_field(&widget(), &spec).map(|a| a.object);

        let object = add(AddFieldSpec {
            field_type: ScalarFieldType::Object,
            ..add_field_spec("details")
        })
        .unwrap();
        assert_eq!(
            object["schema"]["properties"]["details"]["type"],
            json!("object")
        );
        let list = add(AddFieldSpec {
            field_type: ScalarFieldType::ObjectArray,
            ..add_field_spec("items")
        })
        .unwrap();
        assert_eq!(
            list["schema"]["properties"]["items"]["type"],
            json!("array")
        );
        assert_eq!(
            list["schema"]["properties"]["items"]["items"],
            json!({"type": "object"})
        );

        // Discriminating: the enum and default key on a plain `type`, so the
        // nullable wrap must come after them, not before.
        let nullable = add(AddFieldSpec {
            nullable: true,
            enum_values: Some(enum_spec(&[("x", None), ("y", None)])),
            default_value: Some("x".into()),
            ..add_field_spec("code")
        })
        .unwrap();
        let code = &nullable["schema"]["properties"]["code"];
        assert_eq!(code["type"], json!(["string", "null"]));
        assert_eq!(code["default"], json!("x"));
        assert_eq!(crate::managed::state::property_type(code), "string?");
        // And a nullable field stays editable as its base type afterwards.
        assert_eq!(property_enum(code).map(|e| e.values.len()), Some(2));
        let edit = |spec: FieldEditSpec| apply_field_edit(&nullable, "code", &spec);
        let reset = edit(FieldEditSpec {
            default_change: DefaultChange::Set("y".into()),
            ..FieldEditSpec::default()
        })
        .unwrap();
        let code = &reset.object["schema"]["properties"]["code"];
        assert_eq!(
            (&code["type"], &code["default"]),
            (&json!(["string", "null"]), &json!("y"))
        );
        let cleared = edit(FieldEditSpec {
            enum_change: EnumChange::Clear,
            ..FieldEditSpec::default()
        })
        .unwrap();
        let code = &cleared.object["schema"]["properties"]["code"];
        assert_eq!(
            (&code["type"], code.get("enum")),
            (&json!(["string", "null"]), None)
        );
        assert!(
            edit(FieldEditSpec {
                enum_change: EnumChange::Set(enum_spec(&[("x", None)])),
                ..FieldEditSpec::default()
            })
            .is_err(),
            "narrowing a nullable field's enum still needs consent"
        );

        let placed = add(AddFieldSpec {
            after: Some("a".into()),
            ..add_field_spec("code")
        })
        .unwrap();
        assert_eq!(placed["schema"]["order"], json!(["a", "code", "b"]));
        let appended = add(add_field_spec("code")).unwrap();
        assert_eq!(appended["schema"]["order"], json!(["a", "b", "code"]));

        for after in ["missing", "code"] {
            assert!(
                add(AddFieldSpec {
                    after: Some(after.into()),
                    ..add_field_spec("code")
                })
                .is_err(),
                "{after}"
            );
        }
        for kind in ScalarFieldType::ALL {
            assert_eq!(ScalarFieldType::from_label(kind.label()), Some(kind));
            assert_eq!(kind.next().prev(), kind);
        }
    }

    fn enum_spec(values: &[(&str, Option<&str>)]) -> EnumSpec {
        EnumSpec {
            values: values
                .iter()
                .map(|(value, title)| EnumValue {
                    value: (*value).into(),
                    title: title.map(str::to_string),
                })
                .collect(),
        }
    }

    fn managed_doc(object: Value) -> Value {
        json!({ "objects": [object] })
    }

    fn cached_object<'a>(
        state: &'a crate::managed::state::State,
        tenant: &str,
        object_name: &str,
    ) -> &'a Value {
        let LoadState::Loaded(doc) = state.data.get(tenant).unwrap() else {
            panic!("managed cache is not loaded");
        };
        crate::managed::api::object_named(doc, object_name).unwrap()
    }

    #[test]
    fn field_edit_updates_property_and_required_without_touching_order() {
        let object = custom_object(false);
        let spec = FieldEditSpec {
            new_key: Some("custom_code".into()),
            title: Some("New".into()),
            description: Some("New desc".into()),
            required: Some(true),
            searchable: Some(true),
            viewable: Some(true),
            user_editable: Some(true),
            enum_change: EnumChange::Unchanged,
            default_change: DefaultChange::Unchanged,
            allow_narrowing: false,
        };

        let object = apply_field_edit(&object, "custom_code", &spec)
            .unwrap()
            .object;
        let property = &object["schema"]["properties"]["custom_code"];
        assert_eq!(property["title"], json!("New"));
        assert_eq!(property["description"], json!("New desc"));
        assert_eq!(property["searchable"], json!(true));
        assert_eq!(property["viewable"], json!(true));
        assert_eq!(property["userEditable"], json!(true));
        assert_eq!(object["schema"]["required"], json!(["custom_code"]));
        assert_eq!(object["schema"]["order"], json!(["custom_code"]));
    }

    #[test]
    fn field_edit_removes_required_when_cleared() {
        let object = custom_object(true);
        let spec = FieldEditSpec {
            required: Some(false),
            ..FieldEditSpec::default()
        };

        let object = apply_field_edit(&object, "custom_code", &spec)
            .unwrap()
            .object;
        assert_eq!(object["schema"]["required"], json!([]));
    }

    #[test]
    fn field_edit_only_changes_requested_attribute() {
        let object = custom_object(true);
        let spec = FieldEditSpec {
            title: Some("New".into()),
            ..FieldEditSpec::default()
        };

        let edited = apply_field_edit(&object, "custom_code", &spec)
            .unwrap()
            .object;
        let property = &edited["schema"]["properties"]["custom_code"];
        assert_eq!(property["title"], json!("New"));
        assert_eq!(property["description"], json!("Old desc"));
        assert_eq!(property["searchable"], json!(false));
        assert_eq!(property["viewable"], json!(true));
        assert_eq!(property["userEditable"], json!(false));
        assert_eq!(edited["schema"]["required"], json!(["custom_code"]));
    }

    #[test]
    fn field_edit_with_no_attributes_is_a_noop() {
        let object = custom_object(true);
        let edited = apply_field_edit(&object, "custom_code", &FieldEditSpec::default())
            .unwrap()
            .object;
        assert!(crate::managed::api::object_content_equal(&edited, &object));
    }

    #[test]
    fn property_enum_reads_scalar_and_array_constraints() {
        let scalar =
            json!({"type": "string", "enum": ["new"], "options": {"enum_titles": ["New"]}});
        let array = json!({"type": "array", "items": {"type": "string", "enum": ["done"]}});
        assert_eq!(property_enum(&scalar).unwrap().to_items(), ["new:New"]);
        assert_eq!(property_enum(&array).unwrap().to_items(), ["done"]);
        assert!(property_enum(&json!({"type": "string"})).is_none());
    }

    #[test]
    fn property_default_round_trips_supported_values() {
        for property in [
            json!({"type": "string", "default": "saved"}),
            json!({"type": "number", "default": 7.5}),
            json!({"type": "boolean", "default": true}),
            json!({"type": "array", "items": {"type": "string"}, "default": ["a", "b"]}),
        ] {
            let text = property_default(&property).unwrap();
            assert_eq!(
                coerce_default_value(&text, &property).unwrap(),
                property["default"]
            );
        }
        assert_eq!(property_default(&json!({"type": "string"})), None);
    }

    #[test]
    fn field_edit_writes_enums_at_the_declared_target() {
        let string = custom_object(false);
        let string = apply_field_edit(
            &string,
            "custom_code",
            &FieldEditSpec {
                enum_change: EnumChange::Set(enum_spec(&[("new", Some("New")), ("done", None)])),
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert_eq!(
            string["schema"]["properties"]["custom_code"]["enum"],
            json!(["new", "done"])
        );
        assert_eq!(
            string["schema"]["properties"]["custom_code"]["options"]["enum_titles"],
            json!(["New", "done"])
        );

        let number = json!({"name":"test", "schema":{"properties":{"code":{"type":"number"}},"required":[],"order":["code"]}});
        let number = apply_field_edit(
            &number,
            "code",
            &FieldEditSpec {
                enum_change: EnumChange::Set(enum_spec(&[("01", None), ("2", None)])),
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        // Whole numbers stay integers, so the constraint matches a record
        // holding `1` rather than only one holding `1.0`.
        assert_eq!(
            number["schema"]["properties"]["code"]["enum"],
            json!([1, 2])
        );
        assert!(
            apply_field_edit(
                &json!({"name":"test", "schema":{"properties":{"code":{"type":"number"}},"required":[],"order":["code"]}}),
                "code",
                &FieldEditSpec {
                    enum_change: EnumChange::Set(enum_spec(&[("1.5", None)])),
                    ..FieldEditSpec::default()
                },
            )
            .unwrap()
            .object["schema"]["properties"]["code"]["enum"][0]
                .as_f64()
                .is_some_and(|value| (value - 1.5).abs() < f64::EPSILON)
        );

        let array = json!({"name":"test", "schema":{"properties":{"codes":{"type":"array","items":{"type":"string"}}},"required":[],"order":["codes"]}});
        let array = apply_field_edit(
            &array,
            "codes",
            &FieldEditSpec {
                enum_change: EnumChange::Set(enum_spec(&[("new", None)])),
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert_eq!(
            array["schema"]["properties"]["codes"]["items"]["enum"],
            json!(["new"])
        );
    }

    #[test]
    fn enum_edits_reject_unsupported_types_and_relationships() {
        for property in [json!({"type":"boolean"}), json!({"type":"relationship"})] {
            let object = json!({"name":"test", "schema":{"properties":{"value":property},"required":[],"order":["value"]}});
            assert!(
                apply_field_edit(
                    &object,
                    "value",
                    &FieldEditSpec {
                        enum_change: EnumChange::Set(enum_spec(&[("new", None)])),
                        ..FieldEditSpec::default()
                    }
                )
                .is_err()
            );
        }
    }

    #[test]
    fn enum_clear_preserves_other_options_and_narrowing_requires_consent() {
        let object = json!({"name":"test", "schema":{"properties":{"status":{"type":"string", "enum":["new","done"], "options":{"enum_titles":["New","Done"],"widget":"select"}}},"required":[],"order":["status"]}});
        let change = EnumChange::Set(enum_spec(&[("new", None)]));
        assert_eq!(
            removed_enum_values(&object["schema"]["properties"]["status"], &change),
            ["done"]
        );
        assert!(
            removed_enum_values(
                &object["schema"]["properties"]["status"],
                &EnumChange::Set(enum_spec(&[("new", None), ("done", None), ("later", None)]))
            )
            .is_empty()
        );
        assert!(
            removed_enum_values(
                &object["schema"]["properties"]["status"],
                &EnumChange::Clear
            )
            .is_empty()
        );
        assert!(removed_enum_values(&json!({"type":"string"}), &change).is_empty());
        // A stored value we could not have written ourselves still counts as
        // dropped — the guard fails closed on anything it can't canonicalise.
        assert_eq!(
            removed_enum_values(
                &json!({"type": "number", "enum": ["legacy", 1]}),
                &EnumChange::Set(enum_spec(&[("1", None)]))
            ),
            ["legacy"]
        );
        let error = apply_field_edit(
            &object,
            "status",
            &FieldEditSpec {
                enum_change: change.clone(),
                ..FieldEditSpec::default()
            },
        )
        .unwrap_err();
        assert!(error.contains("done") && error.contains("whole-record updates"));
        let narrowed = apply_field_edit(
            &object,
            "status",
            &FieldEditSpec {
                enum_change: change,
                allow_narrowing: true,
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert_eq!(
            narrowed["schema"]["properties"]["status"]["enum"],
            json!(["new"])
        );
        let cleared = apply_field_edit(
            &object,
            "status",
            &FieldEditSpec {
                enum_change: EnumChange::Clear,
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert!(
            cleared["schema"]["properties"]["status"]
                .get("enum")
                .is_none()
        );
        assert!(
            cleared["schema"]["properties"]["status"]["options"]
                .get("enum_titles")
                .is_none()
        );
        assert_eq!(
            cleared["schema"]["properties"]["status"]["options"]["widget"],
            "select"
        );
        let empty_options = apply_field_edit(&json!({"name":"test", "schema":{"properties":{"status":{"type":"string", "enum":["new"], "options":{"enum_titles":["New"]}}},"required":[],"order":["status"]}}), "status", &FieldEditSpec { enum_change: EnumChange::Clear, ..FieldEditSpec::default() }).unwrap().object;
        assert!(
            empty_options["schema"]["properties"]["status"]
                .get("options")
                .is_none()
        );
    }

    #[test]
    fn add_field_accepts_an_enum_constraint() {
        let applied = apply_add_field(
            &json!({"name":"test", "schema":{"properties":{},"required":[],"order":[]}}),
            &AddFieldSpec {
                enum_values: Some(enum_spec(&[("new", None)])),
                ..add_field_spec("status")
            },
        )
        .unwrap();
        assert_eq!(
            applied.object["schema"]["properties"]["status"]["enum"],
            json!(["new"])
        );
    }

    #[test]
    fn add_field_draft_plan_carries_a_typed_array_default() {
        let mut draft = AddFieldState::new(
            "sandbox".into(),
            "test".into(),
            json!({"name":"test", "schema":{"properties":{},"required":[],"order":[]}}),
        );
        draft.key.value = "values".into();
        draft.set_field_type(ScalarFieldType::StringArray);
        draft.default_value.set(r#"["a","b"]"#);

        let spec = add_field_spec_from_draft(&draft).unwrap();
        let applied = apply_add_field(&draft.original_object, &spec).unwrap();
        assert_eq!(
            applied.object["schema"]["properties"]["values"]["default"],
            json!(["a", "b"])
        );
    }

    #[test]
    fn defaults_are_coerced_and_array_defaults_stay_on_the_property() {
        let base = json!({"name":"test", "schema":{"properties":{},"required":[],"order":[]}});
        for (field_type, raw, expected) in [
            (ScalarFieldType::String, "hello", json!("hello")),
            (ScalarFieldType::Number, "7", json!(7)),
            (ScalarFieldType::Number, "0", json!(0)),
            // Written as a float, stored as an integer — the server normalises
            // it that way, and the lost-write confirmation compares what we
            // wrote against what came back.
            (ScalarFieldType::Number, "1.0", json!(1)),
            (ScalarFieldType::Number, "-3.00", json!(-3)),
            (ScalarFieldType::Number, "2.5", json!(2.5)),
            (ScalarFieldType::Boolean, "true", json!(true)),
            (
                ScalarFieldType::StringArray,
                r#"["a","b"]"#,
                json!(["a", "b"]),
            ),
            (ScalarFieldType::StringArray, "[]", json!([])),
        ] {
            let applied = apply_add_field(
                &base,
                &AddFieldSpec {
                    field_type,
                    default_value: Some(raw.into()),
                    nullable: false,
                    after: None,
                    ..add_field_spec("value")
                },
            )
            .unwrap();
            assert_eq!(
                applied.object["schema"]["properties"]["value"]["default"],
                expected
            );
        }
        let array = apply_add_field(
            &base,
            &AddFieldSpec {
                field_type: ScalarFieldType::StringArray,
                default_value: Some(r#"["a"]"#.into()),
                nullable: false,
                after: None,
                ..add_field_spec("values")
            },
        )
        .unwrap()
        .object;
        assert_eq!(
            array["schema"]["properties"]["values"]["default"],
            json!(["a"])
        );
        assert!(
            array["schema"]["properties"]["values"]["items"]
                .get("default")
                .is_none()
        );
    }

    #[test]
    fn defaults_reject_invalid_type_text() {
        for (property, raw) in [
            (json!({"type":"boolean"}), "yes"),
            (json!({"type":"number"}), "not-a-number"),
            (
                json!({"type":"array", "items":{"type":"string"}}),
                "not-json",
            ),
        ] {
            let object = json!({"name":"test", "schema":{"properties":{"value":property},"required":[],"order":["value"]}});
            let error = apply_field_edit(
                &object,
                "value",
                &FieldEditSpec {
                    default_change: DefaultChange::Set(raw.into()),
                    ..FieldEditSpec::default()
                },
            )
            .unwrap_err();
            assert!(
                error.contains("200") && error.contains("404s forever"),
                "{error}"
            );
        }
    }

    #[test]
    fn default_clear_removes_existing_default_and_unrelated_edit_preserves_it() {
        let object = json!({"name":"test", "schema":{"properties":{"value":{"type":"string", "title":"Old", "default":"saved"}},"required":[],"order":["value"]}});
        let cleared = apply_field_edit(
            &object,
            "value",
            &FieldEditSpec {
                default_change: DefaultChange::Clear,
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert!(
            cleared["schema"]["properties"]["value"]
                .get("default")
                .is_none()
        );
        let preserved = apply_field_edit(
            &object,
            "value",
            &FieldEditSpec {
                title: Some("New".into()),
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        // Unrelated saves must retain an existing default.
        assert_eq!(
            preserved["schema"]["properties"]["value"]["default"],
            json!("saved")
        );
    }

    #[test]
    fn defaults_must_remain_in_the_enum_set() {
        let base = json!({"name":"test", "schema":{"properties":{},"required":[],"order":[]}});
        let error = apply_add_field(
            &base,
            &AddFieldSpec {
                enum_values: Some(enum_spec(&[("new", None)])),
                default_value: Some("done".into()),
                nullable: false,
                after: None,
                ..add_field_spec("status")
            },
        )
        .unwrap_err();
        assert!(error.contains("new") && error.contains("VALID_ENUM_VALUE"));

        let object = json!({"name":"test", "schema":{"properties":{"status":{"type":"string", "enum":["new"], "default":"done"}},"required":[],"order":["status"]}});
        assert!(
            apply_field_edit(
                &object,
                "status",
                &FieldEditSpec {
                    default_change: DefaultChange::Set("done".into()),
                    ..FieldEditSpec::default()
                },
            )
            .unwrap_err()
            .contains("new")
        );

        let object = json!({"name":"test", "schema":{"properties":{"status":{"type":"string", "enum":["new","done"], "default":"done"}},"required":[],"order":["status"]}});
        assert!(
            apply_field_edit(
                &object,
                "status",
                &FieldEditSpec {
                    enum_change: EnumChange::Set(enum_spec(&[("new", None)])),
                    allow_narrowing: true,
                    ..FieldEditSpec::default()
                },
            )
            .unwrap_err()
            .contains("VALID_ENUM_VALUE")
        );

        // Narrowing out from under the *stored* default is the refusal above.
        // Narrowing while replacing it in the same command is not — the stale
        // value is on its way out, so checking it would refuse a valid edit.
        let narrowed = apply_field_edit(
            &object,
            "status",
            &FieldEditSpec {
                enum_change: EnumChange::Set(enum_spec(&[("new", None)])),
                default_change: DefaultChange::Set("new".into()),
                allow_narrowing: true,
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert_eq!(
            narrowed["schema"]["properties"]["status"]["default"],
            json!("new")
        );

        // Same shape, but clearing the default instead of replacing it.
        let cleared = apply_field_edit(
            &object,
            "status",
            &FieldEditSpec {
                enum_change: EnumChange::Set(enum_spec(&[("new", None)])),
                default_change: DefaultChange::Clear,
                allow_narrowing: true,
                ..FieldEditSpec::default()
            },
        )
        .unwrap()
        .object;
        assert!(
            cleared["schema"]["properties"]["status"]
                .get("default")
                .is_none()
        );
    }

    #[test]
    fn pure_attribute_edit_leaves_missing_order_entry_unchanged() {
        let object = json!({
            "name": "alpha_user",
            "type": "Managed Object",
            "meta": {},
            "schema": {
                "properties": {
                    "custom_code": {
                        "title": "Old",
                        "type": "string",
                        "searchable": false,
                        "viewable": true,
                        "userEditable": false
                    }
                },
                "required": [],
                "order": ["givenName"]
            }
        });
        let spec = FieldEditSpec {
            title: Some("New".into()),
            ..FieldEditSpec::default()
        };

        let object = apply_field_edit(&object, "custom_code", &spec)
            .unwrap()
            .object;
        assert_eq!(
            object["schema"]["properties"]["custom_code"]["title"],
            json!("New")
        );
        assert_eq!(object["schema"]["order"], json!(["givenName"]));
    }

    #[test]
    fn add_field_auto_prefixes_standard_object_custom_key() {
        let object = json!({
            "name": "alpha_user",
            "type": "Managed Object",
            "meta": {},
            "schema": {"properties": {}, "required": [], "order": []}
        });
        let spec = AddFieldSpec {
            key: "loyaltyId".into(),
            title: Some("Loyalty ID".into()),
            required: true,
            ..add_field_spec("")
        };

        let applied = apply_add_field(&object, &spec).unwrap();
        assert_eq!(applied.field_key, "custom_loyaltyId");
        assert!(applied.object["schema"]["properties"]["custom_loyaltyId"].is_object());
        assert!(applied.object["schema"]["properties"]["loyaltyId"].is_null());
        assert_eq!(
            applied.object["schema"]["order"],
            json!(["custom_loyaltyId"])
        );
        assert_eq!(
            applied.object["schema"]["required"],
            json!(["custom_loyaltyId"])
        );
    }

    #[test]
    fn add_field_rejects_existing_key() {
        let object = custom_object(false);
        let error = apply_add_field(&object, &add_field_spec("custom_code")).unwrap_err();
        assert_eq!(error, "field 'custom_code' already exists");
    }

    #[test]
    fn add_field_materializes_missing_schema() {
        let object = json!({"name": "test_empty"});
        let spec = add_field_spec("first");

        let applied = apply_add_field(&object, &spec).unwrap();
        assert!(applied.object["schema"].is_object());
        assert!(applied.object["schema"]["properties"]["first"].is_object());
        assert_eq!(applied.object["schema"]["order"], json!(["first"]));
    }

    #[test]
    fn add_field_materializes_missing_properties() {
        let object = json!({"name": "test_empty", "schema": {}});
        let spec = add_field_spec("first");

        let applied = apply_add_field(&object, &spec).unwrap();
        assert!(applied.object["schema"]["properties"]["first"].is_object());
        assert_eq!(applied.object["schema"]["order"], json!(["first"]));
    }

    #[test]
    fn add_hook_inserts_top_level_sibling_and_preserves_existing() {
        let object = json!({
            "name": "alpha_lock",
            "schema": {"properties": {}, "required": [], "order": []}
        });

        let added = apply_add_hook(&object, "alpha_lock", "onCreate").unwrap();
        assert_eq!(added["onCreate"]["type"], json!("text/javascript"));
        assert_eq!(
            added["onCreate"]["source"],
            json!("// onCreate for alpha_lock\n")
        );
        assert!(added["schema"].is_object());

        let existing = json!({
            "name": "alpha_lock",
            "schema": {"properties": {}, "required": [], "order": []},
            "onCreate": {"type": "text/javascript", "source": "old();"}
        });
        let unchanged = apply_add_hook(&existing, "alpha_lock", "onCreate").unwrap();
        assert_eq!(unchanged, existing);
    }

    #[test]
    fn delete_hook_removes_only_that_hook_and_refuses_an_absent_one() {
        let object = json!({
            "name": "alpha_lock",
            "schema": {"properties": {}, "required": [], "order": []},
            "onCreate": {"type": "text/javascript", "source": "a();"},
            "onUpdate": {"type": "text/javascript", "source": "b();"}
        });
        let deleted = apply_delete_hook(&object, "alpha_lock", "onCreate").unwrap();
        let mut expected = object.clone();
        expected.as_object_mut().unwrap().remove("onCreate");
        assert_eq!(deleted, expected);

        assert_eq!(
            apply_delete_hook(&deleted, "alpha_lock", "onCreate").unwrap_err(),
            "alpha_lock has no onCreate hook"
        );
        // `schema` is a top-level key too; only lifecycle events are hooks.
        assert!(apply_delete_hook(&object, "alpha_lock", "schema").is_err());
    }

    #[test]
    fn rename_custom_field_keeps_order_and_required_in_sync() {
        let object = custom_object(true);
        let spec = FieldEditSpec {
            new_key: Some("custom_new_code".into()),
            ..FieldEditSpec::default()
        };

        let object = apply_field_edit(&object, "custom_code", &spec)
            .unwrap()
            .object;
        assert!(object["schema"]["properties"]["custom_code"].is_null());
        assert!(object["schema"]["properties"]["custom_new_code"].is_object());
        assert_eq!(object["schema"]["order"], json!(["custom_new_code"]));
        assert_eq!(object["schema"]["required"], json!(["custom_new_code"]));
    }

    #[test]
    fn rename_field_plan_mutation_updates_order_required_and_rejects_collisions() {
        let object = json!({
            "name": "alpha_lock",
            "schema": {
                "properties": {
                    "before": {"type": "string"},
                    "old_key": {"type": "string"},
                    "after": {"type": "string"}
                },
                "order": ["before", "old_key", "after"],
                "required": ["old_key"]
            }
        });
        let spec = RenameFieldSpec {
            new_key: "new_key".into(),
        };

        let renamed = apply_rename_field(&object, "old_key", &spec).unwrap();
        let properties = renamed["schema"]["properties"].as_object().unwrap();
        assert!(properties.contains_key("new_key"));
        assert!(!properties.contains_key("old_key"));
        // Field display order is governed by schema.order, not properties key
        // position, so we only assert order/required are kept in sync.
        assert_eq!(
            renamed["schema"]["order"],
            json!(["before", "new_key", "after"])
        );
        assert_eq!(renamed["schema"]["required"], json!(["new_key"]));

        let error = apply_rename_field(
            &object,
            "old_key",
            &RenameFieldSpec {
                new_key: "after".into(),
            },
        )
        .unwrap_err();
        assert_eq!(error, "field 'after' already exists");

        let unchanged = apply_rename_field(
            &object,
            "old_key",
            &RenameFieldSpec {
                new_key: "old_key".into(),
            },
        )
        .unwrap();
        assert!(crate::managed::api::object_content_equal(
            &unchanged, &object
        ));
    }

    #[test]
    fn delete_custom_field_keeps_order_and_required_in_sync() {
        let object = custom_object(true);

        let object = apply_delete_field(&object, "custom_code", &DeleteFieldSpec).unwrap();
        assert!(object["schema"]["properties"]["custom_code"].is_null());
        assert_eq!(object["schema"]["order"], json!([]));
        assert_eq!(object["schema"]["required"], json!([]));
    }

    #[test]
    fn delete_standard_field_is_blocked_by_capability() {
        let object = json!({
            "name": "alpha_user",
            "type": "Managed Object",
            "meta": {},
            "schema": {
                "properties": {"givenName": {"type": "string"}},
                "required": ["givenName"],
                "order": ["givenName"]
            }
        });
        let error = apply_delete_field(&object, "givenName", &DeleteFieldSpec).unwrap_err();
        assert!(error.contains("Standard fields"));
    }

    #[test]
    fn failed_update_reverts_cache_and_expires_pending_undo() {
        let previous = json!({
            "name": "alpha_user",
            "type": "Managed Object",
            "meta": {},
            "schema": {
                "properties": {
                    "custom_code": {"title": "Old", "type": "string"}
                },
                "required": [],
                "order": ["custom_code"]
            }
        });
        let optimistic = json!({
            "name": "alpha_user",
            "type": "Managed Object",
            "meta": {},
            "schema": {
                "properties": {
                    "custom_code": {"title": "Unsaved", "type": "string"}
                },
                "required": [],
                "order": ["custom_code"]
            }
        });
        let mut state = crate::managed::state::State::new();
        state.data.insert(
            "sandbox".into(),
            LoadState::Loaded(managed_doc(optimistic.clone())),
        );
        state
            .in_flight_writes
            .insert(("sandbox".into(), "alpha_user".into()));

        let mut undo = MemoryLog::new();
        let undo_id = undo
            .record(UndoEntry::pending(
                "sandbox".to_string(),
                "managed",
                "Revert managed object alpha_user",
                Sensitivity::TenantConfig,
                Capability::Undoable,
                Some(UndoOp::ManagedObjectReplace {
                    tenant: "sandbox".to_string(),
                    object_name: "alpha_user".to_string(),
                    body: previous.clone(),
                }),
                ConflictCheck::ContentEqualsAfter { body: optimistic },
            ))
            .unwrap();

        revert_failed_update(
            &mut state,
            &mut undo,
            "sandbox",
            "alpha_user",
            undo_id,
            previous.clone(),
        )
        .unwrap();

        assert!(crate::managed::api::object_content_equal(
            cached_object(&state, "sandbox", "alpha_user"),
            &previous
        ));
        let resnapshot = cached_object(&state, "sandbox", "alpha_user").clone();
        assert!(crate::managed::api::object_content_equal(
            &resnapshot,
            &previous
        ));
        assert!(
            state
                .failed_writes
                .contains(&("sandbox".into(), "alpha_user".into()))
        );
        assert_eq!(undo.load(undo_id).unwrap().status, EntryStatus::Expired);
    }

    #[test]
    fn failed_update_does_not_reinsert_object_missing_from_cache() {
        let previous = json!({
            "name": "alpha_user",
            "schema": {"properties": {}, "required": [], "order": []}
        });
        let mut state = crate::managed::state::State::new();
        state
            .data
            .insert("sandbox".into(), LoadState::Loaded(json!({"objects": []})));
        let mut undo = MemoryLog::new();
        let undo_id = undo
            .record(UndoEntry::pending(
                "sandbox".to_string(),
                "managed",
                "Revert managed object alpha_user",
                Sensitivity::TenantConfig,
                Capability::Undoable,
                Some(UndoOp::ManagedObjectReplace {
                    tenant: "sandbox".to_string(),
                    object_name: "alpha_user".to_string(),
                    body: previous.clone(),
                }),
                ConflictCheck::ContentEqualsAfter { body: json!({}) },
            ))
            .unwrap();

        revert_failed_update(
            &mut state,
            &mut undo,
            "sandbox",
            "alpha_user",
            undo_id,
            previous,
        )
        .unwrap();

        let LoadState::Loaded(doc) = state.data.get("sandbox").unwrap() else {
            panic!("managed cache is not loaded");
        };
        assert!(crate::managed::api::objects(doc).unwrap().is_empty());
        assert_eq!(undo.load(undo_id).unwrap().status, EntryStatus::Expired);
    }

    #[test]
    fn rename_object_repoints_scalar_and_array_relationships() {
        let doc = json!({"objects": [
            {"name": "A", "schema": {"properties": {}}},
            {"name": "B", "schema": {"properties": {"a": {"type": "relationship", "resourceCollection": [{"path": "managed/A"}]}}}},
            {"name": "C", "schema": {"properties": {"as": {"type": "array", "items": {"type": "relationship", "resourceCollection": [{"path": "managed/A"}]}}}}}
        ]});
        let (renamed, count) = rename_object_in_doc(&doc, "A", "A2").unwrap();
        assert_eq!(count, 2);
        assert_eq!(renamed["objects"][0]["name"], "A2");
        assert_eq!(
            renamed["objects"][1]["schema"]["properties"]["a"]["resourceCollection"][0]["path"],
            "managed/A2"
        );
        assert_eq!(
            renamed["objects"][2]["schema"]["properties"]["as"]["items"]["resourceCollection"][0]["path"],
            "managed/A2"
        );
    }

    #[test]
    fn rename_object_rejects_collision_and_missing_source() {
        let doc = json!({"objects": [{"name": "A"}, {"name": "B"}]});
        assert!(rename_object_in_doc(&doc, "A", "B").is_err());
        assert!(rename_object_in_doc(&doc, "missing", "C").is_err());
    }

    #[test]
    fn delete_object_removes_inbound_relationships_and_schema_references() {
        let doc = json!({"objects": [
            {"name": "A", "schema": {"properties": {}}},
            {"name": "B", "schema": {
                "properties": {
                    "a": {"type": "relationship", "resourceCollection": [{"path": "managed/A"}]},
                    "keep": {"type": "string"}
                },
                "order": ["a", "keep"],
                "required": ["a", "keep"]
            }},
            {"name": "C", "schema": {
                "properties": {
                    "as": {"type": "array", "items": {"type": "relationship", "resourceCollection": [{"path": "managed/A"}]}}
                },
                "order": ["as"],
                "required": ["as"]
            }}
        ]});
        let (deleted, inbound) = delete_object_in_doc(&doc, "A").unwrap();
        let removed = |object: &str, key: &str| Inbound {
            object: object.into(),
            key: key.into(),
            removed: true,
        };
        assert_eq!(inbound, vec![removed("B", "a"), removed("C", "as")]);
        assert_eq!(deleted["objects"].as_array().unwrap().len(), 2);
        assert!(
            deleted["objects"][0]["schema"]["properties"]
                .get("a")
                .is_none()
        );
        assert_eq!(deleted["objects"][0]["schema"]["order"], json!(["keep"]));
        assert_eq!(deleted["objects"][0]["schema"]["required"], json!(["keep"]));
        assert!(
            deleted["objects"][1]["schema"]["properties"]
                .get("as")
                .is_none()
        );
        assert_eq!(deleted["objects"][1]["schema"]["order"], json!([]));
        assert_eq!(deleted["objects"][1]["schema"]["required"], json!([]));
    }

    /// Astra round 4: a property targeting the deleted object *and* another
    /// keeps the other target, its reverse key and its required entry. Both
    /// partners are reciprocal, so the result must verify clean: healthy in,
    /// healthy out (round 7 — the old fixture was dangling to begin with).
    #[test]
    fn delete_object_only_narrows_a_relationship_with_other_targets() {
        let from = json!({"type": "array", "items": {"type": "relationship",
            "reverseRelationship": true, "reversePropertyName": "to",
            "resourceCollection": [{"path": "managed/B"}]}});
        let doc = json!({"objects": [
            {"name": "A", "schema": {"properties": {"from": from}}},
            {"name": "B", "schema": {
                "properties": {
                    "to": {"type": "array", "items": {"type": "relationship",
                        "reverseRelationship": true, "reversePropertyName": "from",
                        "resourceCollection": [{"path": "managed/A"}, {"path": "managed/C"}]}}
                },
                "required": ["to"]
            }},
            {"name": "C", "schema": {"properties": {"from": from}}}
        ]});
        let healthy = |doc: &Value| {
            let report = crate::managed::verify::report(doc, &json!({}), "B", None).unwrap();
            report.stale.is_empty() && report.pairs.iter().all(|pair| pair.problems.is_empty())
        };
        assert!(healthy(&doc));
        let (deleted, inbound) = delete_object_in_doc(&doc, "A").unwrap();
        assert!(healthy(&deleted), "{deleted:#}");
        assert_eq!(
            inbound,
            vec![Inbound {
                object: "B".into(),
                key: "to".into(),
                removed: false
            }]
        );
        let to = &deleted["objects"][0]["schema"]["properties"]["to"];
        assert_eq!(
            to["items"]["resourceCollection"],
            json!([{"path": "managed/C"}])
        );
        assert_eq!(to["items"]["reversePropertyName"], json!("from"));
        assert_eq!(deleted["objects"][0]["schema"]["required"], json!(["to"]));
    }

    /// Sol round 6: a standard field the delete would remove outright is
    /// refused, as `relationship delete` refuses it; a custom one is removed.
    #[test]
    fn delete_object_refuses_to_remove_a_standard_field() {
        let doc = |key: &str| {
            json!({"objects": [
                {"name": "A", "schema": {"properties": {}}},
                {"name": "S", "meta": {}, "schema": {"properties": {
                    key: {"type": "relationship", "resourceCollection": [{"path": "managed/A"}]}
                }}}
            ]})
        };
        let error = delete_object_in_doc(&doc("owner"), "A").unwrap_err();
        assert!(error.contains("'S.owner' is a standard field"), "{error}");
        assert!(delete_object_in_doc(&doc("custom_owner"), "A").is_ok());
    }

    #[test]
    fn delete_object_rejects_unknown_object() {
        let doc = json!({"objects": [{"name": "A"}]});
        assert_eq!(
            delete_object_in_doc(&doc, "missing").unwrap_err(),
            "No managed object named 'missing'"
        );
    }

    #[test]
    fn delete_object_without_inbound_relationships_reports_none() {
        let doc = json!({"objects": [
            {"name": "A", "schema": {"properties": {}}},
            {"name": "B", "schema": {"properties": {"name": {"type": "string"}}}}
        ]});
        let (_, inbound) = delete_object_in_doc(&doc, "A").unwrap();
        assert!(inbound.is_empty());
        assert!(inbound_relationships(&doc, "A").is_empty());
    }

    #[test]
    fn create_object_appends_minimal_shape() {
        let doc = json!({"objects": []});
        let created = create_object_in_doc(&doc, "test_object", "Test object", "").unwrap();
        let object = &created["objects"][0];
        assert_eq!(object["name"], json!("test_object"));
        assert_eq!(object["schema"]["type"], json!("object"));
        assert_eq!(object["schema"]["title"], json!("Test object"));
        assert_eq!(object["schema"]["properties"], json!({}));
        assert_eq!(object["schema"]["required"], json!([]));
        assert_eq!(object["schema"]["order"], json!([]));
        assert!(object["schema"].get("description").is_none());
    }

    #[test]
    fn create_object_includes_description_and_falls_back_to_name_for_title() {
        let doc = json!({"objects": []});
        let created = create_object_in_doc(&doc, "test_object", "", "Description").unwrap();
        assert_eq!(
            created["objects"][0]["schema"]["title"],
            json!("test_object")
        );
        assert_eq!(
            created["objects"][0]["schema"]["description"],
            json!("Description")
        );
    }

    #[test]
    fn create_object_rejects_name_collision() {
        let doc = json!({"objects": [{"name": "test_object"}]});
        assert!(create_object_in_doc(&doc, "test_object", "", "").is_err());
    }

    fn relationship_doc(names: &[&str]) -> Value {
        json!({"objects": names
            .iter()
            .map(|name| json!({"name": name, "schema": {"properties": {}, "order": [], "required": []}}))
            .collect::<Vec<_>>()
        })
    }

    fn one_relationship(target: &str, reverse_key: Option<&str>) -> Value {
        let mut node = json!({
            "type": "relationship",
            "reverseRelationship": reverse_key.is_some(),
            "resourceCollection": [{"path": target}],
        });
        if let Some(reverse_key) = reverse_key {
            node["reversePropertyName"] = json!(reverse_key);
        }
        node
    }

    fn many_relationship(target: &str, reverse_key: Option<&str>) -> Value {
        json!({"type": "array", "items": one_relationship(target, reverse_key)})
    }

    #[test]
    fn existing_reverse_cardinality_reads_the_target_not_the_claim() {
        // The source names the reverse property; only the target says what
        // shape it is, or whether it exists at all. Shared by the TUI form and
        // `aic managed relationship set`, so both round-trip the same state.
        let doc = json!({"objects": [
            {"name": "a", "schema": {"properties": {}}},
            {"name": "b", "schema": {"properties": {
                "single": {"type": "relationship"},
                "multiple": {"type": "array", "items": {"type": "relationship"}},
            }}},
        ]});

        for (reverse_key, expected) in [
            (None, ReverseCardinality::None),
            (Some("single"), ReverseCardinality::One),
            (Some("multiple"), ReverseCardinality::Many),
            (Some("never_created"), ReverseCardinality::Dangling),
        ] {
            assert_eq!(
                existing_reverse_cardinality(&doc, "b", reverse_key),
                expected,
                "{reverse_key:?}"
            );
        }
        // An absent target object cannot be carrying the property either.
        assert_eq!(
            existing_reverse_cardinality(&doc, "gone", Some("whatever")),
            ReverseCardinality::Dangling
        );
    }

    #[test]
    fn dangling_reverses_flags_only_the_half_declared_pairs() {
        let doc = json!({"objects": [
            {"name": "alpha_application", "schema": {"properties": {
                // Ping's own shape: names a property alpha_user does not have.
                "members": many_relationship("managed/alpha_user", Some("applications")),
                "owners": many_relationship("managed/alpha_user", Some("ownerOfApp")),
                // One-way by declaration — nothing is claimed, nothing is missing.
                "icon": one_relationship("managed/alpha_user", None),
                // Target object is not in the document at all.
                "ghosts": many_relationship("managed/gone", Some("apps")),
                // Outside `managed/`: the target's schema is not in this
                // document, so there is nothing to check the name against.
                "authzRoles": many_relationship("internal/role", Some("authzMembers")),
                "name": {"type": "string"},
            }}},
            {"name": "alpha_user", "schema": {"properties": {
                "manager": one_relationship("managed/alpha_user", Some("reports")),
                "reports": many_relationship("managed/alpha_user", Some("manager")),
            }}},
        ]});

        let found = dangling_reverses(&doc);

        let named = found
            .iter()
            .map(|entry| {
                format!(
                    "{}.{} -> {}.{}",
                    entry.source_object, entry.key, entry.target_object, entry.reverse_key
                )
            })
            .collect::<Vec<_>>();
        // Sorted by source object then key, so the warning is reproducible.
        assert_eq!(
            named,
            [
                "alpha_application.ghosts -> gone.apps",
                "alpha_application.members -> alpha_user.applications",
                "alpha_application.owners -> alpha_user.ownerOfApp",
            ]
        );
    }

    /// Ping's shape: `alpha_application.members` names `alpha_user.applications`,
    /// which `alpha_user` does not have. Returns the document and the form an
    /// operator gets by opening that relationship.
    fn dangling_pair() -> (Value, crate::managed::state::RelationshipFormState) {
        let source_property = many_relationship("managed/alpha_user", Some("applications"));
        let doc = json!({"objects": [
            {"name": "alpha_application", "schema": {
                "properties": {"members": source_property.clone()},
                "order": ["members"],
                "required": [],
            }},
            {"name": "alpha_user", "schema": {
                "properties": {"userName": {"type": "string"}},
                "order": ["userName"],
                "required": [],
            }},
        ]});
        let form = crate::managed::state::RelationshipFormState::edit(
            "sandbox".into(),
            "alpha_application".into(),
            doc.clone(),
            "members".into(),
            source_property,
        )
        .unwrap();
        (doc, form)
    }

    fn saved(doc: &Value, form: &crate::managed::state::RelationshipFormState) -> Value {
        let target = form.target_name.clone().unwrap();
        let spec = relationship_spec_from_form(form, target);
        apply_relationship_spec(doc, &spec, form.previous.as_ref()).unwrap()
    }

    fn members_node(doc: &Value) -> &Value {
        &doc["objects"][0]["schema"]["properties"]["members"]["items"]
    }

    #[test]
    fn saving_an_untouched_dangling_relationship_decides_nothing() {
        // Both directions of harm: seeding `One` wrote `applications` onto
        // `alpha_user`, seeding `None` stripped the source's claim. An operator
        // who opened the form to change something else asked for neither.
        let (doc, form) = dangling_pair();

        let updated = saved(&doc, &form);

        assert_eq!(
            crate::managed::api::object_named(&updated, "alpha_user").unwrap(),
            crate::managed::api::object_named(&doc, "alpha_user").unwrap(),
            "the target object must come out untouched"
        );
        assert_eq!(members_node(&updated)["reverseRelationship"], json!(true));
        assert_eq!(
            members_node(&updated)["reversePropertyName"],
            json!("applications")
        );
        // Still dangling, because that is what the tenant has.
        assert_eq!(dangling_reverses(&updated).len(), 1);
    }

    #[test]
    fn choosing_a_reverse_on_a_dangling_relationship_is_honoured() {
        // The state is sticky only while untouched: an explicit `None` clears
        // the claim, an explicit cardinality creates the missing property.
        let (doc, mut form) = dangling_pair();
        form.reverse = ReverseCardinality::None;

        let cleared = saved(&doc, &form);

        assert_eq!(members_node(&cleared)["reverseRelationship"], json!(false));
        assert!(members_node(&cleared).get("reversePropertyName").is_none());
        assert_eq!(dangling_reverses(&cleared), vec![]);
        assert_eq!(
            crate::managed::api::object_named(&cleared, "alpha_user").unwrap(),
            crate::managed::api::object_named(&doc, "alpha_user").unwrap(),
            "clearing the claim is a source-only edit"
        );

        let (doc, mut form) = dangling_pair();
        form.reverse = ReverseCardinality::Many;

        let created = saved(&doc, &form);

        assert_eq!(
            created["objects"][1]["schema"]["properties"]["applications"]["type"],
            json!("array")
        );
        assert_eq!(dangling_reverses(&created), vec![]);
    }

    #[test]
    fn a_relationship_this_tool_writes_never_dangles() {
        // Both sides are written by `apply_relationship_spec`, so its output is
        // the reference the audit should always pass — including the one-way
        // case, where nothing is claimed. `Dangling` is excluded on purpose: it
        // restates a claim the tenant already has, so it is the one spec that is
        // *meant* to leave a dangle.
        for reverse in [
            ReverseCardinality::None,
            ReverseCardinality::One,
            ReverseCardinality::Many,
        ] {
            for forward in [Cardinality::One, Cardinality::Many] {
                let doc = relationship_doc(&["a", "b"]);
                let spec = relationship_spec(forward, reverse);
                let updated = apply_relationship_spec(&doc, &spec, None).unwrap();

                assert_eq!(
                    dangling_reverses(&updated),
                    vec![],
                    "{forward:?}/{reverse:?}"
                );
            }
        }
    }

    #[test]
    fn dangling_reverses_survives_objects_without_a_schema() {
        let doc = json!({"objects": [
            {"name": "no_schema"},
            {"schema": {"properties": {}}},
            {"name": "a", "schema": {"properties": {
                "owner": one_relationship("managed/no_schema", Some("owned")),
            }}},
        ]});

        assert_eq!(
            dangling_reverses(&doc),
            vec![DanglingReverse {
                source_object: "a".into(),
                key: "owner".into(),
                target_object: "no_schema".into(),
                reverse_key: "owned".into(),
            }]
        );
        assert_eq!(dangling_reverses(&json!({})), vec![]);
    }

    fn relationship_spec(forward: Cardinality, reverse: ReverseCardinality) -> RelationshipSpec {
        RelationshipSpec {
            source_object: "a".into(),
            key: "owner".into(),
            title: "Owner".into(),
            description: "Owning object".into(),
            target_object: "b".into(),
            forward,
            reverse,
            reverse_key: "owned".into(),
            searchable: true,
            viewable: false,
            return_by_default: None,
            user_editable: false,
            required: true,
            validate: true,
            ref_properties: Vec::new(),
        }
    }

    #[test]
    fn return_by_default_is_set_on_the_named_outer_property() {
        for forward in [Cardinality::One, Cardinality::Many] {
            let mut spec = relationship_spec(forward, ReverseCardinality::Many);
            spec.return_by_default = Some(true);
            let doc = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
            let owner = &doc["objects"][0]["schema"]["properties"]["owner"];
            assert_eq!(owner["returnByDefault"], json!(true));
            assert!(owner["items"].get("returnByDefault").is_none());
            assert_eq!(
                doc["objects"][1]["schema"]["properties"]["owned"]["returnByDefault"],
                json!(false)
            );
        }
    }

    #[test]
    fn editing_return_by_default_and_omitting_it_on_an_already_true_end() {
        let mut spec = decorated_spec(Cardinality::Many);
        let doc = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
        let doc = decorate(doc, spec.forward);
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let mut expected = doc.clone();
        expected["objects"][0]["schema"]["properties"]["owner"]["returnByDefault"] = json!(true);

        spec.return_by_default = Some(true);
        let enabled = apply_relationship_spec(&doc, &spec, Some(&previous)).unwrap();
        assert_eq!(enabled, expected);

        spec.return_by_default = None;
        assert_eq!(
            apply_relationship_spec(&enabled, &spec, Some(&previous)).unwrap(),
            enabled
        );

        spec.return_by_default = Some(false);
        assert_eq!(
            apply_relationship_spec(&enabled, &spec, Some(&previous)).unwrap(),
            doc
        );
    }

    #[test]
    fn editing_only_return_by_default_leaves_sparse_properties_sparse() {
        let spec = relationship_spec(Cardinality::Many, ReverseCardinality::Many);
        let mut doc = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
        let property = &mut doc["objects"][0]["schema"]["properties"]["owner"];
        property.as_object_mut().unwrap().remove("viewable");
        property["items"]
            .as_object_mut()
            .unwrap()
            .remove("validate");
        let mut expected = doc.clone();
        expected["objects"][0]["schema"]["properties"]["owner"]["returnByDefault"] = json!(true);

        let enabled = apply_relationship_return_by_default(&doc, &spec, true).unwrap();
        assert_eq!(enabled, expected);
        assert_eq!(
            apply_relationship_return_by_default(&enabled, &spec, false).unwrap(),
            doc
        );
    }

    #[test]
    fn relationship_create_supports_all_cardinality_combinations() {
        for forward in [Cardinality::One, Cardinality::Many] {
            for reverse in [
                ReverseCardinality::None,
                ReverseCardinality::One,
                ReverseCardinality::Many,
            ] {
                let spec = relationship_spec(forward, reverse);
                let updated =
                    apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
                let source = &updated["objects"][0]["schema"]["properties"]["owner"];
                let source_node = if forward == Cardinality::Many {
                    &source["items"]
                } else {
                    source
                };
                assert_eq!(
                    source["type"],
                    json!(if forward == Cardinality::Many {
                        "array"
                    } else {
                        "relationship"
                    })
                );
                assert_eq!(
                    source_node["reverseRelationship"],
                    json!(reverse != ReverseCardinality::None)
                );
                assert_eq!(
                    source_node.get("reversePropertyName").is_some(),
                    reverse != ReverseCardinality::None
                );
                assert_eq!(updated["objects"][0]["schema"]["order"], json!(["owner"]));
                assert_eq!(
                    updated["objects"][0]["schema"]["required"],
                    json!(["owner"])
                );

                let reverse_property = &updated["objects"][1]["schema"]["properties"]["owned"];
                if reverse == ReverseCardinality::None {
                    assert!(reverse_property.is_null());
                    assert_eq!(updated["objects"][1]["schema"]["order"], json!([]));
                } else {
                    assert_eq!(
                        reverse_property["type"],
                        json!(if reverse == ReverseCardinality::Many {
                            "array"
                        } else {
                            "relationship"
                        })
                    );
                    let reverse_node = if reverse == ReverseCardinality::Many {
                        &reverse_property["items"]
                    } else {
                        reverse_property
                    };
                    assert_eq!(reverse_node["reversePropertyName"], json!("owner"));
                    assert_eq!(updated["objects"][1]["schema"]["order"], json!(["owned"]));
                    assert_eq!(updated["objects"][1]["schema"]["required"], json!([]));
                }
            }
        }
    }

    #[test]
    fn relationship_self_reference_keeps_both_ends_on_one_object() {
        let mut spec = relationship_spec(Cardinality::One, ReverseCardinality::Many);
        spec.source_object = "a".into();
        spec.target_object = "a".into();
        let updated = apply_relationship_spec(&relationship_doc(&["a"]), &spec, None).unwrap();
        let properties = &updated["objects"][0]["schema"]["properties"];
        assert_eq!(properties["owner"]["reversePropertyName"], json!("owned"));
        assert_eq!(
            properties["owned"]["items"]["reversePropertyName"],
            json!("owner")
        );

        spec.reverse_key = "owner".into();
        assert!(apply_relationship_spec(&relationship_doc(&["a"]), &spec, None).is_err());
    }

    #[test]
    fn relationship_places_attributes_and_custom_ref_properties_on_the_right_nodes() {
        let mut spec = relationship_spec(Cardinality::Many, ReverseCardinality::One);
        spec.ref_properties.push(RefProperty {
            name: "grantType".into(),
            label: "Grant".into(),
            kind: crate::managed::state::RefPropType::String,
        });
        let updated = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
        let source = &updated["objects"][0]["schema"]["properties"]["owner"];
        assert_eq!(source["searchable"], json!(true));
        assert_eq!(source["viewable"], json!(false));
        assert_eq!(source["userEditable"], json!(false));
        assert_eq!(source["returnByDefault"], json!(false));
        assert_eq!(source["items"]["validate"], json!(true));
        assert_eq!(
            source["items"]["properties"]["_refProperties"]["properties"]["grantType"]["label"],
            json!("Grant")
        );
        assert_eq!(
            updated["objects"][1]["schema"]["properties"]["owned"]["properties"]["_refProperties"]
                ["properties"],
            json!({"_id": {"type": "string"}})
        );
    }

    /// `config/managed` accepts a resource collection with no `query`, so only the
    /// console notices when one goes missing — and it notices by refusing to open
    /// the page. Pin it on both ends of the pair.
    #[test]
    fn relationship_resource_collections_carry_a_query_for_the_console() {
        let query = json!({"fields": [], "queryFilter": "true", "sortKeys": []});
        let spec = relationship_spec(Cardinality::Many, ReverseCardinality::One);
        let updated = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();

        assert_eq!(
            updated["objects"][0]["schema"]["properties"]["owner"]["items"]["resourceCollection"],
            json!([{"path": "managed/b", "label": "b", "query": query}])
        );
        assert_eq!(
            updated["objects"][1]["schema"]["properties"]["owned"]["resourceCollection"],
            json!([{"path": "managed/a", "label": "a", "query": query}])
        );
    }

    #[test]
    fn commit_ref_prop_adds_a_serialized_custom_property() {
        let doc = relationship_doc(&["a", "b"]);
        let mut form = crate::managed::state::RelationshipFormState::new_create(
            "sandbox".into(),
            "a".into(),
            doc.clone(),
        );
        let mut draft = crate::managed::state::RefPropDraft::new_add();
        draft.name.set("grantType");
        draft.label.set("Grant");

        commit_ref_prop(&mut form, &draft).unwrap();

        assert_eq!(form.ref_properties.len(), 1);
        let mut spec = relationship_spec(Cardinality::One, ReverseCardinality::None);
        spec.ref_properties = form.ref_properties;
        let updated = apply_relationship_spec(&doc, &spec, None).unwrap();
        assert_eq!(
            updated["objects"][0]["schema"]["properties"]["owner"]["properties"]["_refProperties"]
                ["properties"]["grantType"],
            json!({"type": "string", "label": "Grant", "propName": "grantType"})
        );
        assert_eq!(
            updated["objects"][0]["schema"]["properties"]["owner"]["properties"]["_refProperties"]
                ["properties"]["_id"],
            json!({"type": "string"})
        );
    }

    #[test]
    fn commit_ref_prop_validates_names_and_replaces_in_place() {
        let doc = relationship_doc(&["a", "b"]);
        let mut form = crate::managed::state::RelationshipFormState::new_create(
            "sandbox".into(),
            "a".into(),
            doc,
        );
        let mut draft = crate::managed::state::RefPropDraft::new_add();
        for invalid in ["", "_id", "not-valid"] {
            draft.name.set(invalid);
            assert!(commit_ref_prop(&mut form, &draft).is_err());
        }

        draft.name.set("note");
        commit_ref_prop(&mut form, &draft).unwrap();
        assert!(commit_ref_prop(&mut form, &draft).is_err());

        let mut edit = crate::managed::state::RefPropDraft::edit(0, &form.ref_properties[0]);
        edit.label.set("Note");
        edit.kind = crate::managed::state::RefPropType::Boolean;
        commit_ref_prop(&mut form, &edit).unwrap();

        assert_eq!(form.ref_properties.len(), 1);
        assert_eq!(form.ref_properties[0].name, "note");
        assert_eq!(form.ref_properties[0].label, "Note");
        assert_eq!(
            form.ref_properties[0].kind,
            crate::managed::state::RefPropType::Boolean
        );
    }

    #[test]
    fn relationship_edit_reconciles_reverse_drops_and_target_repoints() {
        let original = apply_relationship_spec(
            &relationship_doc(&["a", "b", "c"]),
            &relationship_spec(Cardinality::One, ReverseCardinality::One),
            None,
        )
        .unwrap();
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let dropped = apply_relationship_spec(
            &original,
            &relationship_spec(Cardinality::Many, ReverseCardinality::None),
            Some(&previous),
        )
        .unwrap();
        assert!(dropped["objects"][0]["schema"]["properties"]["owner"]["items"].is_object());
        assert_eq!(
            dropped["objects"][0]["schema"]["required"],
            json!(["owner"])
        );
        assert!(dropped["objects"][1]["schema"]["properties"]["owned"].is_null());

        let mut repointed = relationship_spec(Cardinality::One, ReverseCardinality::Many);
        repointed.target_object = "c".into();
        let repointed = apply_relationship_spec(&original, &repointed, Some(&previous)).unwrap();
        assert!(repointed["objects"][1]["schema"]["properties"]["owned"].is_null());
        assert!(repointed["objects"][2]["schema"]["properties"]["owned"].is_object());
        assert_eq!(
            repointed["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"][0]["path"],
            json!("managed/c")
        );
    }

    #[test]
    fn relationship_edit_refuses_forward_and_reverse_key_renames() {
        let original = apply_relationship_spec(
            &relationship_doc(&["a", "b"]),
            &relationship_spec(Cardinality::One, ReverseCardinality::One),
            None,
        )
        .unwrap();
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let mut forward = relationship_spec(Cardinality::One, ReverseCardinality::One);
        forward.key = "owners".into();
        let mut reverse = relationship_spec(Cardinality::One, ReverseCardinality::One);
        reverse.reverse_key = "ownedBy".into();
        for renamed in [forward, reverse] {
            let error = apply_relationship_spec(&original, &renamed, Some(&previous)).unwrap_err();
            assert_eq!(error, crate::managed::state::RELATIONSHIP_RENAME_REFUSAL);
        }
        // Control: the same edit with both keys unchanged is accepted.
        let unchanged = relationship_spec(Cardinality::Many, ReverseCardinality::One);
        assert!(apply_relationship_spec(&original, &unchanged, Some(&previous)).is_ok());
    }

    #[test]
    fn relationship_delete_removes_both_ends_and_nothing_else() {
        let mut spec = relationship_spec(Cardinality::Many, ReverseCardinality::One);
        spec.required = true;
        let mut doc = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
        for object in ["a", "b"] {
            let object = crate::managed::api::object_named_mut(&mut doc, object).unwrap();
            object["schema"]["properties"]["keep"] = json!({"type": "string"});
            object["schema"]["order"]
                .as_array_mut()
                .unwrap()
                .push(json!("keep"));
        }

        let updated = apply_delete_relationship(&doc, "a", "owner").unwrap();
        let a = crate::managed::api::object_named(&updated, "a").unwrap();
        let b = crate::managed::api::object_named(&updated, "b").unwrap();
        assert_eq!(
            a["schema"]["properties"],
            json!({"keep": {"type": "string"}})
        );
        assert_eq!(a["schema"]["order"], json!(["keep"]));
        assert_eq!(a["schema"]["required"], json!([]));
        assert_eq!(
            b["schema"]["properties"],
            json!({"keep": {"type": "string"}})
        );
        assert_eq!(b["schema"]["order"], json!(["keep"]));

        let error = apply_delete_relationship(&updated, "a", "keep").unwrap_err();
        assert_eq!(error, "field 'a.keep' is not a relationship");
    }

    #[test]
    fn relationship_delete_from_the_reverse_end_prunes_the_other_required_list() {
        let mut spec = relationship_spec(Cardinality::One, ReverseCardinality::One);
        spec.required = true;
        let doc = apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
        assert_eq!(
            crate::managed::api::object_named(&doc, "a").unwrap()["schema"]["required"],
            json!(["owner"])
        );
        let updated = apply_delete_relationship(&doc, "b", "owned").unwrap();
        let a = crate::managed::api::object_named(&updated, "a").unwrap();
        assert_eq!(a["schema"]["properties"], json!({}));
        assert_eq!(a["schema"]["required"], json!([]));
    }

    #[test]
    fn relationship_delete_refuses_a_reverse_that_is_not_its_other_end() {
        let doc = |reverse: Value| {
            json!({"objects": [
                {"name": "a", "schema": {"properties": {
                    "owner": one_relationship("managed/b", Some("owned")),
                }, "order": ["owner"], "required": []}},
                {"name": "b", "schema": {"properties": {"owned": reverse},
                    "order": ["owned"], "required": []}},
                {"name": "c", "schema": {"properties": {}, "order": [], "required": []}},
            ]})
        };
        for impostor in [
            json!({"type": "string"}),
            one_relationship("managed/c", None),
            one_relationship("managed/a", Some("somethingElse")),
        ] {
            let error = apply_delete_relationship(&doc(impostor), "a", "owner").unwrap_err();
            assert!(error.contains("not a relationship back to it"), "{error}");
        }
        // Controls: the real reverse, with or without naming us back, goes.
        for reverse in [
            one_relationship("managed/a", Some("owner")),
            one_relationship("managed/a", None),
        ] {
            let updated = apply_delete_relationship(&doc(reverse), "a", "owner").unwrap();
            let b = crate::managed::api::object_named(&updated, "b").unwrap();
            assert_eq!(b["schema"]["properties"], json!({}));
        }
    }

    fn two_target_relationship(first: &str, second: &str, reverse_key: &str) -> Value {
        let mut node = one_relationship(first, Some(reverse_key));
        node["resourceCollection"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path": second}));
        node
    }

    #[test]
    fn relationship_delete_refuses_a_multi_target_end_in_either_order() {
        let doc = |owned: Value| {
            json!({"objects": [
                {"name": "a", "schema": {"properties": {
                    "owner": one_relationship("managed/b", Some("owned")),
                }, "order": ["owner"], "required": []}},
                {"name": "b", "schema": {"properties": {"owned": owned},
                    "order": ["owned"], "required": []}},
                {"name": "c", "schema": {"properties": {
                    "owner": one_relationship("managed/b", Some("owned")),
                }, "order": ["owner"], "required": []}},
            ]})
        };
        // `b.owned` also serves `c.owner`: deleting it with `a.owner` would
        // break c. Order must not matter — the first path is not the claim.
        for owned in [
            two_target_relationship("managed/a", "managed/c", "owner"),
            two_target_relationship("managed/c", "managed/a", "owner"),
        ] {
            let error = apply_delete_relationship(&doc(owned), "a", "owner").unwrap_err();
            assert!(error.contains("relationship to 2 object types"), "{error}");
        }
        // The source end is held to the same rule.
        let source_multi = json!({"objects": [
            {"name": "a", "schema": {"properties": {
                "owner": two_target_relationship("managed/b", "managed/c", "owned"),
            }, "order": ["owner"], "required": []}},
            {"name": "b", "schema": {"properties": {}, "order": [], "required": []}},
            {"name": "c", "schema": {"properties": {}, "order": [], "required": []}},
        ]});
        let error = apply_delete_relationship(&source_multi, "a", "owner").unwrap_err();
        assert!(error.contains("relationship to 2 object types"), "{error}");
    }

    #[test]
    fn a_kept_reverse_is_reciprocal_whatever_its_target_order() {
        let doc = |owned: Value| {
            json!({"objects": [
                {"name": "a", "schema": {"properties": {
                    "owner": one_relationship("managed/b", Some("owned")),
                }, "order": ["owner"], "required": []}},
                {"name": "b", "schema": {"properties": {"owned": owned},
                    "order": ["owned"], "required": []}},
            ]})
        };
        // Both reviewers' case: `internal/role` listed first made the editor's
        // parser give up, so a rewrite that keeps both ends was refused.
        for owned in [
            two_target_relationship("managed/a", "internal/role", "owner"),
            two_target_relationship("internal/role", "managed/a", "owner"),
        ] {
            assert_eq!(
                checked_reverse(&doc(owned.clone()), "a", "owner", "b", "owned", false),
                Ok(true),
                "{owned}"
            );
            let mut many = json!({"type": "array", "items": owned});
            many["items"]["type"] = json!("relationship");
            assert_eq!(
                checked_reverse(&doc(many), "a", "owner", "b", "owned", false),
                Ok(true)
            );
        }
    }

    #[test]
    fn relationship_set_dropping_a_reverse_obeys_the_delete_rules() {
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let doc = |b: Value| {
            json!({"objects": [
                {"name": "a", "schema": {"properties": {
                    "owner": one_relationship("managed/b", Some("owned")),
                }, "order": ["owner"], "required": []}},
                b,
            ]})
        };
        let b = |owned: Value, meta: bool| {
            let mut b = json!({"name": "b", "schema": {"properties": {"owned": owned},
                "order": ["owned"], "required": ["owned"]}});
            if meta {
                b["meta"] = json!({});
            }
            b
        };
        let drop = relationship_spec(Cardinality::One, ReverseCardinality::None);

        // A scalar the source merely claims is not its reverse to remove.
        let error = apply_relationship_spec(
            &doc(b(json!({"type": "string"}), false)),
            &drop,
            Some(&previous),
        )
        .unwrap_err();
        assert!(error.contains("not a relationship back to it"), "{error}");

        // A standard field is not deletable by any verb.
        let error = apply_relationship_spec(
            &doc(b(one_relationship("managed/a", Some("owner")), true)),
            &drop,
            Some(&previous),
        )
        .unwrap_err();
        assert!(error.contains("standard field"), "{error}");

        // The real reverse goes, and takes its required entry with it.
        let updated = apply_relationship_spec(
            &doc(b(one_relationship("managed/a", Some("owner")), false)),
            &drop,
            Some(&previous),
        )
        .unwrap();
        let b = crate::managed::api::object_named(&updated, "b").unwrap();
        assert_eq!(b["schema"]["properties"], json!({}));
        assert_eq!(b["schema"]["required"], json!([]));
    }

    #[test]
    fn relationship_set_keeping_a_reverse_still_refuses_to_overwrite_an_impostor() {
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let doc = json!({"objects": [
            {"name": "a", "schema": {"properties": {
                "owner": one_relationship("managed/b", Some("owned")),
            }, "order": ["owner"], "required": []}},
            {"name": "b", "schema": {"properties": {"owned": {"type": "string"}},
                "order": ["owned"], "required": []}},
        ]});
        let keep = relationship_spec(Cardinality::One, ReverseCardinality::One);
        let error = apply_relationship_spec(&doc, &keep, Some(&previous)).unwrap_err();
        assert!(error.contains("not a relationship back to it"), "{error}");
    }

    #[test]
    fn relationship_delete_refuses_standard_fields_like_field_delete_does() {
        let doc = json!({"objects": [
            {"name": "alpha_user", "meta": {}, "schema": {"properties": {
                "roles": many_relationship("managed/b", None),
            }, "order": ["roles"], "required": []}},
            {"name": "b", "schema": {"properties": {}, "order": [], "required": []}},
        ]});
        let object = crate::managed::api::object_named(&doc, "alpha_user").unwrap();
        assert!(apply_delete_field(object, "roles", &DeleteFieldSpec).is_err());
        let error = apply_delete_relationship(&doc, "alpha_user", "roles").unwrap_err();
        assert!(error.contains("standard field"), "{error}");
    }

    #[test]
    fn retargeting_a_reverse_to_another_object_is_not_a_rename() {
        let original = apply_relationship_spec(
            &relationship_doc(&["a", "b", "c"]),
            &relationship_spec(Cardinality::One, ReverseCardinality::One),
            None,
        )
        .unwrap();
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let mut retarget = relationship_spec(Cardinality::One, ReverseCardinality::One);
        retarget.target_object = "c".into();
        retarget.reverse_key = "owners".into();
        let updated = apply_relationship_spec(&original, &retarget, Some(&previous)).unwrap();
        let c = crate::managed::api::object_named(&updated, "c").unwrap();
        assert!(c["schema"]["properties"].get("owners").is_some());
    }

    #[test]
    fn field_rename_refuses_relationship_properties_of_both_shapes() {
        let object = json!({
            "name": "a",
            "schema": {
                "properties": {
                    "one": one_relationship("managed/b", Some("back")),
                    "many": many_relationship("managed/b", None),
                    "plain": {"type": "string"}
                },
                "order": ["one", "many", "plain"],
                "required": []
            }
        });
        for key in ["one", "many"] {
            let error = apply_rename_field(
                &object,
                key,
                &RenameFieldSpec {
                    new_key: "renamed".into(),
                },
            )
            .unwrap_err();
            assert_eq!(
                error,
                crate::managed::state::RELATIONSHIP_RENAME_REFUSAL,
                "{key}"
            );
        }
        // Control: a scalar on the same object still renames.
        let renamed = apply_rename_field(
            &object,
            "plain",
            &RenameFieldSpec {
                new_key: "renamed".into(),
            },
        )
        .unwrap();
        assert!(renamed["schema"]["properties"]["renamed"].is_object());
    }

    /// The spec a form would submit for a relationship it did not touch, plus
    /// the one custom `_refProperties` definition `decorate` annotates.
    fn decorated_spec(forward: Cardinality) -> RelationshipSpec {
        let mut spec = relationship_spec(forward, ReverseCardinality::Many);
        spec.ref_properties.push(RefProperty {
            name: "grantType".into(),
            label: "Grant".into(),
            kind: crate::managed::state::RefPropType::String,
        });
        spec
    }

    /// Dresses a freshly built pair in what a console-created relationship also
    /// carries and this form does not model: `policies`, the node's `id`, the
    /// resource collection's `notify`/`label`/`query.fields`, a second
    /// collection entry outside `managed/`, and the console's extra
    /// `_refProperties` attributes. The neighbouring scalar pins `schema.order`.
    /// Assumes the pair was built with a has-many reverse.
    fn decorate(mut doc: Value, forward: Cardinality) -> Value {
        let source = &mut doc["objects"][0]["schema"];
        source["properties"]["first"] = json!({"type": "string"});
        // Ahead of the scalar, so appending on save would be visible.
        source["order"] = json!(["owner", "first"]);
        let property = &mut source["properties"]["owner"];
        property["policies"] = json!([{"policyId": "cannot-contain-characters"}]);
        if forward == Cardinality::Many {
            // Only a has-many property has a level of its own to collide at.
            property["collides"] = json!("wrapper");
        }
        let node = if forward == Cardinality::Many {
            &mut property["items"]
        } else {
            property
        };
        node["id"] = json!("owner");
        node["notifySelf"] = json!(false);
        node["collides"] = json!("node");
        node["properties"]["_futureMetadata"] = json!({"whatever": true});
        node["properties"]["_ref"]["description"] = json!("Relationship reference");
        node["properties"]["_refProperties"]["properties"]["grantType"]["required"] = json!(false);
        node["properties"]["_refProperties"]["properties"]["grantType"]["labelText"] =
            json!("Grant type");
        let collection = &mut node["resourceCollection"];
        collection[0]["id"] = json!("b");
        collection[0]["notify"] = json!(true);
        collection[0]["label"] = json!("Owner of");
        collection[0]["query"]["fields"] = json!(["userName"]);
        collection
            .as_array_mut()
            .unwrap()
            .push(json!({"path": "internal/role", "label": "Internal role"}));

        let target = &mut doc["objects"][1]["schema"];
        target["properties"]["firstB"] = json!({"type": "string"});
        target["order"] = json!(["owned", "firstB"]);
        target["properties"]["owned"]["policies"] = json!([]);
        target["properties"]["owned"]["items"]["resourceCollection"][0]["notify"] = json!(false);
        doc
    }

    /// A save that changes nothing must write nothing. The builders reconstruct
    /// a relationship from the form's typed fields, so every key they do not
    /// model — and the property's slot in `schema.order` — is lost unless it is
    /// carried across. Nothing on this tenant depends on those keys today (every
    /// `policies` is `[]`), which is exactly why the loss would go unnoticed.
    #[test]
    fn an_untouched_relationship_edit_rewrites_nothing() {
        for forward in [Cardinality::One, Cardinality::Many] {
            let spec = decorated_spec(forward);
            let created =
                apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
            let tenant = decorate(created, forward);
            let previous = PreviousRelationship {
                old_key: "owner".into(),
                old_target: "b".into(),
                old_reverse_key: Some("owned".into()),
            };

            let saved = apply_relationship_spec(&tenant, &spec, Some(&previous)).unwrap();

            assert_eq!(saved, tenant, "{forward:?}");
        }
    }

    /// The other half of the same rule: carrying the old property across must
    /// not smother what the operator did change. Each assertion here fails for
    /// an implementation that simply keeps the old property.
    #[test]
    fn a_relationship_edit_still_applies_what_the_form_changed() {
        let created = apply_relationship_spec(
            &relationship_doc(&["a", "b", "c"]),
            &decorated_spec(Cardinality::One),
            None,
        )
        .unwrap();
        let tenant = decorate(created, Cardinality::One);
        let mut spec = decorated_spec(Cardinality::One);
        spec.title = String::new();
        spec.target_object = "c".into();
        spec.validate = false;
        spec.ref_properties.clear();
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };

        let saved = apply_relationship_spec(&tenant, &spec, Some(&previous)).unwrap();
        let property = &saved["objects"][0]["schema"]["properties"]["owner"];

        assert!(property["title"].is_null());
        assert_eq!(property["validate"], json!(false));
        // The target it was repointed away from goes; the entry the form never
        // modelled stays.
        assert_eq!(
            property["resourceCollection"],
            json!([
                {
                    "path": "managed/c",
                    "label": "c",
                    "query": {"fields": [], "queryFilter": "true", "sortKeys": []},
                },
                {"path": "internal/role", "label": "Internal role"},
            ])
        );
        assert_eq!(
            property["policies"],
            json!([{"policyId": "cannot-contain-characters"}])
        );
        assert_eq!(property["id"], json!("owner"));
        // A custom `_refProperties` definition is modelled, so dropping it is
        // the operator's intent; a member of `properties` the builder never
        // writes is not modelled and stays.
        let ref_properties = &property["properties"]["_refProperties"]["properties"];
        assert!(ref_properties["grantType"].is_null());
        assert_eq!(ref_properties["_id"], json!({"type": "string"}));
        assert_eq!(
            property["properties"]["_futureMetadata"],
            json!({"whatever": true})
        );
        // The reverse moved objects, so it takes its unmodelled keys with it.
        assert!(saved["objects"][1]["schema"]["properties"]["owned"].is_null());
        assert_eq!(
            saved["objects"][2]["schema"]["properties"]["owned"]["policies"],
            json!([])
        );
    }

    /// A cardinality flip restructures the property, so an unmodelled key has to
    /// be *placed*, not merely kept. `policies` belongs to the managed property
    /// at either cardinality; the console's node metadata belongs to the
    /// relationship node, which for has-one is the property itself. Where the
    /// old shape carried a key at both levels, the node's copy is the one that
    /// belongs on a merged has-one object.
    #[test]
    fn a_cardinality_flip_places_unmodelled_keys_by_level() {
        for (from, to) in [
            (Cardinality::One, Cardinality::Many),
            (Cardinality::Many, Cardinality::One),
        ] {
            let created = apply_relationship_spec(
                &relationship_doc(&["a", "b"]),
                &decorated_spec(from),
                None,
            )
            .unwrap();
            let tenant = decorate(created, from);
            let previous = PreviousRelationship {
                old_key: "owner".into(),
                old_target: "b".into(),
                old_reverse_key: Some("owned".into()),
            };

            let saved =
                apply_relationship_spec(&tenant, &decorated_spec(to), Some(&previous)).unwrap();

            let flip = format!("{from:?} -> {to:?}");
            let property = &saved["objects"][0]["schema"]["properties"]["owner"];
            let node = if to == Cardinality::Many {
                &property["items"]
            } else {
                property
            };
            assert_eq!(
                property["policies"],
                json!([{"policyId": "cannot-contain-characters"}]),
                "{flip}"
            );
            assert_eq!(node["id"], json!("owner"), "{flip}");
            assert_eq!(node["notifySelf"], json!(false), "{flip}");
            assert_eq!(node["collides"], json!("node"), "{flip}");
            assert_eq!(
                node["properties"]["_futureMetadata"],
                json!({"whatever": true}),
                "{flip}"
            );
            if to == Cardinality::Many {
                assert!(property["id"].is_null(), "{flip}");
                assert!(node["policies"].is_null(), "{flip}");
            }
        }
    }

    /// A self-referential pair holds both ends in one `schema.order`, and both
    /// are removed before either is put back — so a slot recorded as an index
    /// is stale by the time the second one is inserted.
    #[test]
    fn a_self_referential_save_keeps_both_ends_where_they_were() {
        for order in [
            json!(["owner", "x", "owned", "y"]),
            json!(["owned", "x", "owner", "y"]),
        ] {
            let mut spec = relationship_spec(Cardinality::One, ReverseCardinality::One);
            spec.target_object = "a".into();
            let mut tenant =
                apply_relationship_spec(&relationship_doc(&["a"]), &spec, None).unwrap();
            let schema = &mut tenant["objects"][0]["schema"];
            schema["properties"]["x"] = json!({"type": "string"});
            schema["properties"]["y"] = json!({"type": "string"});
            schema["order"] = order.clone();
            let previous = PreviousRelationship {
                old_key: "owner".into(),
                old_target: "a".into(),
                old_reverse_key: Some("owned".into()),
            };

            let saved = apply_relationship_spec(&tenant, &spec, Some(&previous)).unwrap();

            assert_eq!(saved, tenant, "{order}");
        }
    }

    #[test]
    fn editing_either_end_keeps_the_other_ends_flags() {
        // Each end carries flags the builder would never write, and different
        // from each other, so a reset to defaults or a copy across ends shows.
        for (forward, reverse) in [
            (Cardinality::Many, ReverseCardinality::One),
            (Cardinality::One, ReverseCardinality::Many),
        ] {
            let spec = relationship_spec(forward, reverse);
            let mut tenant =
                apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
            let owned = &mut tenant["objects"][1]["schema"]["properties"]["owned"];
            owned["searchable"] = json!(true);
            owned["userEditable"] = json!(false);
            owned["viewable"] = json!(false);
            owned["title"] = json!("Owned things");
            owned.as_object_mut().unwrap().remove("returnByDefault");
            relationship_node_mut(owned).unwrap()["validate"] = json!(true);
            let previous = PreviousRelationship {
                old_key: "owner".into(),
                old_target: "b".into(),
                old_reverse_key: Some("owned".into()),
            };
            let mut edited = spec.clone();
            edited.searchable = !spec.searchable;

            let saved = apply_relationship_spec(&tenant, &edited, Some(&previous)).unwrap();

            let reverse_end =
                |doc: &Value| doc["objects"][1]["schema"]["properties"]["owned"].clone();
            assert_eq!(
                reverse_end(&saved),
                reverse_end(&tenant),
                "{forward:?}/{reverse:?}"
            );
            assert_eq!(
                saved["objects"][0]["schema"]["properties"]["owner"]["searchable"],
                json!(edited.searchable),
            );
        }
    }

    #[test]
    fn a_reverse_whose_cardinality_changes_is_rebuilt() {
        let spec = relationship_spec(Cardinality::One, ReverseCardinality::One);
        let mut tenant =
            apply_relationship_spec(&relationship_doc(&["a", "b"]), &spec, None).unwrap();
        tenant["objects"][1]["schema"]["properties"]["owned"]["searchable"] = json!(true);
        let previous = PreviousRelationship {
            old_key: "owner".into(),
            old_target: "b".into(),
            old_reverse_key: Some("owned".into()),
        };
        let flipped = relationship_spec(Cardinality::One, ReverseCardinality::Many);

        let saved = apply_relationship_spec(&tenant, &flipped, Some(&previous)).unwrap();

        assert_eq!(
            saved["objects"][1]["schema"]["properties"]["owned"],
            reverse_property(&flipped).unwrap(),
        );
    }

    #[test]
    fn relationship_rejects_invalid_intent_and_property_collisions() {
        let spec = relationship_spec(Cardinality::One, ReverseCardinality::One);
        assert!(apply_relationship_spec(&relationship_doc(&["b"]), &spec, None).is_err());
        let mut invalid = spec.clone();
        invalid.key = "not-valid".into();
        assert!(apply_relationship_spec(&relationship_doc(&["a", "b"]), &invalid, None).is_err());
        invalid = spec.clone();
        invalid.reverse_key.clear();
        assert!(apply_relationship_spec(&relationship_doc(&["a", "b"]), &invalid, None).is_err());
        let colliding = json!({"objects": [
            {"name": "a", "schema": {"properties": {"owner": {"type": "string"}}}},
            {"name": "b", "schema": {"properties": {}}}
        ]});
        assert!(apply_relationship_spec(&colliding, &spec, None).is_err());
    }

    #[test]
    fn parse_relationship_round_trips_source_property() {
        let mut spec = relationship_spec(Cardinality::Many, ReverseCardinality::One);
        spec.ref_properties.push(RefProperty {
            name: "grantType".into(),
            label: "Grant".into(),
            kind: crate::managed::state::RefPropType::String,
        });
        assert_eq!(
            parse_relationship(&source_property(&spec)),
            Some(ParsedRelationship {
                forward: Cardinality::Many,
                target: "b".into(),
                reverse_key: Some("owned".into()),
                searchable: true,
                viewable: false,
                user_editable: false,
                validate: true,
                ref_property_names: vec!["grantType".into()],
            })
        );
    }

    #[test]
    fn parse_ref_properties_keeps_custom_definitions() {
        let property = json!({"type": "relationship", "properties": {"_refProperties": {"properties": {"_id": {"type": "string"}, "note": {"type": "string", "label": "Note"}, "rank": {"type": "number"}, "enabled": {"type": "boolean"}}}}});
        let properties = parse_ref_properties(&property);
        assert_eq!(properties.len(), 3);
        assert_eq!(properties[0].name, "enabled");
        assert_eq!(properties[1].label, "Note");
        assert_eq!(
            properties[2].kind,
            crate::managed::state::RefPropType::Number
        );
    }

    #[test]
    fn enum_eligibility_accepts_scalar_and_scalar_array_only() {
        for property in [
            json!({"type": "string"}),
            json!({"type": "number"}),
            json!({"type": "integer"}),
            json!({"type": "array", "items": {"type": "string"}}),
            json!({"type": "array", "items": {"type": "number"}}),
            json!({"type": "array", "items": {"type": "integer"}}),
        ] {
            assert!(enum_constraint_eligible(&property), "{property}");
        }
        for property in [
            json!({"type": "boolean"}),
            json!({"type": "relationship"}),
            json!({"type": "array", "items": {"type": "relationship"}}),
        ] {
            assert!(!enum_constraint_eligible(&property), "{property}");
        }
    }

    fn metadata_doc(property: Value) -> Value {
        json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {"owner": property}}}]})
    }

    fn many(title: &str, fields: Value, target: &str) -> Value {
        json!({"type": "array", "title": title, "description": "d",
            "items": {"type": "relationship", "title": title,
                "resourceCollection": [
                    {"path": target, "label": "B", "query": {"queryFilter": "true", "fields": fields}},
                    {"path": "managed/c", "query": {"fields": ["x"]}}]}})
    }

    #[test]
    fn restore_merges_title_description_and_query_fields_only() {
        // What the console leaves after recreating: new title, trimmed fields,
        // and a structural change (validate) a snapshot must not undo.
        let mut console = many("Console", json!([]), "managed/b");
        console["items"]["validate"] = json!(true);
        console["description"] = json!("console");
        let saved = many("Owner", json!(["name", "mail"]), "managed/b");
        let (doc, changes) =
            apply_relationship_metadata(&metadata_doc(console), "a", "owner", &saved).unwrap();
        let property = &doc["objects"][0]["schema"]["properties"]["owner"];
        assert_eq!(property["title"], "Owner");
        assert_eq!(property["description"], "d");
        assert_eq!(property["items"]["title"], "Owner");
        assert_eq!(
            property["items"]["resourceCollection"][0]["query"],
            json!({"queryFilter": "true", "fields": ["name", "mail"]})
        );
        assert_eq!(
            property["items"]["resourceCollection"][1]["query"]["fields"],
            json!(["x"])
        );
        assert_eq!(property["items"]["validate"], true);
        assert_eq!(changes.len(), 4, "{changes:?}");
    }

    #[test]
    fn restore_matches_targets_by_path_and_refuses_another_shape() {
        let current = many("T", json!([]), "managed/b");
        let other_target = many("T", json!(["name"]), "managed/z");
        let (_, changes) = apply_relationship_metadata(
            &metadata_doc(current.clone()),
            "a",
            "owner",
            &other_target,
        )
        .unwrap();
        assert!(changes.is_empty(), "{changes:?}");
        let single = json!({"type": "relationship", "title": "T"});
        assert!(
            apply_relationship_metadata(&metadata_doc(current.clone()), "a", "owner", &single)
                .is_err()
        );
        assert!(
            apply_relationship_metadata(&metadata_doc(current), "a", "missing", &other_target)
                .is_err()
        );
    }
}
