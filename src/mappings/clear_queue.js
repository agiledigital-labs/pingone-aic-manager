// The queue resource ignores revisions. Re-read the state and claim marker
// immediately before deleting, but a node can still claim in between.
(function () {
    var until = Math.min(deadline, Date.now() + 20000);
    var results = [];
    for (var i = 0; i < ids.length; i++) {
        var id = String(ids[i]);
        if (Date.now() >= until) {
            results.push({id: id, status: "not_reached"});
            continue;
        }
        try {
            var path = "sync/queue/" + encodeURIComponent(id);
            var item = openidm.read(path, null, ["state", "nodeId", "mapping"]);
            if (item == null) {
                results.push({id: id, status: "already_gone"});
            } else if (item.state != "PENDING" || item.nodeId != null || item.mapping != mapping) {
                results.push({id: id, status: "skipped"});
            } else if (Date.now() >= until) {
                results.push({id: id, status: "not_reached"});
            } else {
                openidm["delete"](path, null);
                results.push({id: id, status: "deleted"});
            }
        } catch (e) {
            var missing = e.javaException && e.javaException.getCode &&
                e.javaException.getCode() == 404;
            if (missing) {
                results.push({id: id, status: "already_gone"});
            } else {
                results.push({id: id, status: "failed", error: String(e)});
            }
        }
    }
    return results;
}());
