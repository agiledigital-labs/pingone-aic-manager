import java.util.ArrayList;
import java.util.List;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;
import org.mozilla.javascript.Undefined;
import org.mozilla.javascript.Wrapper;

/** Real Java collections for the bindings AIC hands over as Java collections. */
final class JavaCollections {
  private JavaCollections() {}

  /** HostOps "javaList": a script array's elements as a presented {@code java.util.ArrayList}. */
  static Object list(Context cx, Scriptable scope, Object array, boolean immutable) {
    List<Object> list = new ArrayList<Object>();
    if (array instanceof Scriptable) {
      Scriptable items = (Scriptable) array;
      long length = org.mozilla.javascript.ScriptRuntime.toUint32(ScriptableObject.getProperty(items, "length"));
      for (int i = 0; i < length; i += 1) {
        list.add(element(ScriptableObject.getProperty(items, i)));
      }
    } else if (array != null && array != Undefined.instance) {
      throw Context.reportRuntimeError("rhino-local: javaList needs an array");
    }
    // An immutable list refuses add() and the other writers as Java does: an
    // UnsupportedOperationException with no message.
    if (immutable) {
      list = java.util.Collections.unmodifiableList(list);
    }
    return cx.getWrapFactory().wrapAsJavaObject(cx, ScriptableObject.getTopLevelScope(scope), new SequenceFacade(list), List.class);
  }

  /**
   * HostOps "javaSet": a script array's elements as a {@code java.util.HashSet}, which a script
   * holds as a plain Java object. A context whose allow-list lacks the class gets the engine's
   * own refusal when it asks for one.
   */
  static Object set(Context cx, Scriptable scope, Object array) {
    java.util.Set<Object> set = new java.util.HashSet<Object>();
    if (array instanceof Scriptable) {
      Scriptable items = (Scriptable) array;
      long length = org.mozilla.javascript.ScriptRuntime.toUint32(ScriptableObject.getProperty(items, "length"));
      for (int i = 0; i < length; i += 1) {
        set.add(element(ScriptableObject.getProperty(items, i)));
      }
    }
    return cx.getWrapFactory().wrapAsJavaObject(cx, ScriptableObject.getTopLevelScope(scope), set, java.util.HashSet.class);
  }

  /** What a script value is once it is inside a Java list. */
  private static Object element(Object value) {
    if (value == Scriptable.NOT_FOUND || value == Undefined.instance) {
      return null;
    }
    if (value instanceof CharSequence) {
      return value.toString();
    }
    if (value instanceof Wrapper) {
      return ((Wrapper) value).unwrap();
    }
    return value;
  }

  /** HostOps "javaJson". */
  static Object json(Context cx, Scriptable scope, String text, boolean whole) {
    Object value = MapFacade.present(Json.parse(text), whole);
    return value == null ? null : Context.javaToJS(value, ScriptableObject.getTopLevelScope(scope));
  }

  /** HostOps "javaMapEntries". */
  static Object entries(Context cx, Scriptable scope, Object value) {
    Object raw = value instanceof Wrapper ? ((Wrapper) value).unwrap() : null;
    if (!(raw instanceof MapFacade)) {
      return null;
    }
    java.util.Map<String, Object> map = ((MapFacade) raw).delegate();
    Scriptable top = ScriptableObject.getTopLevelScope(scope);
    List<Object> out = new ArrayList<Object>();
    for (java.util.Map.Entry<String, Object> entry : map.entrySet()) {
      Object item = entry.getValue();
      out.add(cx.newArray(top, new Object[] {entry.getKey(), item == null ? null : Context.javaToJS(item, top)}));
    }
    return cx.newArray(top, out.toArray());
  }

  /** HostOps "javaListItems". */
  static Object items(Context cx, Scriptable scope, Object value) {
    Object raw = value instanceof Wrapper ? ((Wrapper) value).unwrap() : null;
    if (!(raw instanceof SequenceFacade)) {
      return null;
    }
    List<Object> list = ((SequenceFacade) raw).delegate();
    Object[] items = new Object[list.size()];
    Scriptable top = ScriptableObject.getTopLevelScope(scope);
    for (int i = 0; i < items.length; i += 1) {
      Object item = list.get(i);
      items[i] = item == null ? null : Context.javaToJS(item, top);
    }
    return cx.newArray(top, items);
  }
}
