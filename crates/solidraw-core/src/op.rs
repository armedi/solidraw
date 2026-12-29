//! Universal scene mutation protocol.

use serde::{Deserialize, Serialize};

use crate::kind::{ElementKind, NodeId};
use crate::props::PropName;
use crate::source::StructuralKey;
use crate::value::PropValue;

/// One renderer mutation. Explicit node ids let the JS bridge batch ops.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SceneOp {
    CreateElement {
        id: NodeId,
        kind: ElementKind,
        source: Option<StructuralKey>,
    },
    CreateText {
        id: NodeId,
        text: String,
    },
    SetSource {
        id: NodeId,
        source: Option<StructuralKey>,
    },
    SetProp {
        id: NodeId,
        name: PropName,
        value: PropValue,
    },
    RemoveProp {
        id: NodeId,
        name: PropName,
    },
    ReplaceText {
        id: NodeId,
        text: String,
    },
    InsertBefore {
        parent: NodeId,
        child: NodeId,
        anchor: Option<NodeId>,
    },
    RemoveNode {
        id: NodeId,
    },
    DestroyNode {
        id: NodeId,
    },
    Clear,
}
