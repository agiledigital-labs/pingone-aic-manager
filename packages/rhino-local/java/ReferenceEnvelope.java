import org.mozilla.javascript.Callable;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.Function;
import org.mozilla.javascript.NativeArray;
import org.mozilla.javascript.NativeObject;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;

/** Builds a reference envelope when every operation the script could intercept is intrinsic. */
final class ReferenceEnvelope {
  private static final Object ACCESSOR = new Object();
  private static final String ID = "_id";
  private static final String REV = "_rev";
  private static final String REF = "_ref";
  private static final String COLLECTION = "_refResourceCollection";
  private static final String RESOURCE_ID = "_refResourceId";
  private static final String RESOURCE_REV = "_refResourceRev";
  private static final String PROPERTIES = "_refProperties";
  private static final String[] BARE = {REF, COLLECTION, RESOURCE_ID, PROPERTIES};
  private static final String[] FULL = {ID, REV, REF, COLLECTION, RESOURCE_ID, RESOURCE_REV, PROPERTIES};

  private final ScriptContextScope top;
  private final ScriptableObject standard;
  private final Builtin object;
  private final Builtin string;
  private final Builtin array;
  private final Builtin function;
  private final ScriptableObject hasOwn;
  private final Object call;
  private final Object lastIndexOf;
  private final Object forEach;
  private Function hasHelper;

  // A raw preamble can supply its own helper before runtime.cjs runs. Require
  // the ordinary top-level helper as well as the native methods it calls.
  private static final String HAS = """
      function __rhinoLocalHas(object, key) {
          return Object.prototype.hasOwnProperty.call(object, key);
      }
      """.strip();

  /** Captured from the fresh standard objects, before any job JavaScript runs. */
  ReferenceEnvelope(ScriptContextScope top) {
    this.top = top;
    this.standard = (ScriptableObject) top.getPrototype();
    this.object = new Builtin(standard, "Object");
    this.string = new Builtin(standard, "String");
    this.array = new Builtin(standard, "Array");
    this.function = new Builtin(standard, "Function");
    this.hasOwn = (ScriptableObject) own(object.prototype, "hasOwnProperty");
    this.call = own(function.prototype, "call");
    this.lastIndexOf = own(string.prototype, "lastIndexOf");
    this.forEach = own(array.prototype, "forEach");
  }

  boolean useHelper(Context cx, Object value) {
    if (!(value instanceof Function helper)
        || !"org.mozilla.javascript.InterpretedFunction".equals(helper.getClass().getName())
        || helper.getParentScope() != top || !HAS.equals(cx.decompileFunction(helper, 0).strip())) {
      return false;
    }
    hasHelper = helper;
    return true;
  }

  /** A null result leaves the original JavaScript operation in charge. */
  Object project(Object input, Object selection) {
    if (!(input instanceof NativeObject record) || record.getClass() != NativeObject.class
        || !(selection instanceof NativeArray keys) || keys.getClass() != NativeArray.class
        || record.getPrototype() != object.prototype || keys.getPrototype() != array.prototype) {
      return null;
    }
    boolean bare = keys.getLength() == BARE.length;
    if (!matches(keys, bare ? BARE : FULL)) return null;

    // Check data slots without running accessors. A mutation must run through
    // the JavaScript path, where it sees the original application order.
    if (hasHelper == null || !top.hasDefaultBindings() || top.getPrototype() != standard
        || !top.hasEngineBinding("__rhinoLocalHas", hasHelper)
        || !object.unchanged(top, standard) || !string.unchanged(top, standard)
        || !array.unchanged(top, standard) || !function.unchanged(top, standard)
        || object.prototype.getPrototype() != null
        || own(keys, "forEach") != Scriptable.NOT_FOUND || own(array.prototype, "forEach") != forEach
        || own(string.prototype, "lastIndexOf") != lastIndexOf
        || own(object.prototype, "hasOwnProperty") != hasOwn
        || hasOwn.getPrototype() != function.prototype || own(hasOwn, "call") != Scriptable.NOT_FOUND
        || own(function.prototype, "call") != call) {
      return null;
    }
    for (String name : FULL) {
      if (object.prototype.has(name, object.prototype)) return null;
    }

    Object ref = own(record, REF);
    Object collection = own(record, COLLECTION);
    Object id = own(record, RESOURCE_ID);
    Object target = own(record, ID);
    Object rev = own(record, REV);
    Object resourceRev = own(record, RESOURCE_REV);
    Object properties = own(record, PROPERTIES);
    if (!(ref instanceof String) || !data(collection) || !data(id) || !data(target)
        || !data(rev) || resourceRev == ACCESSOR || properties == ACCESSOR) {
      return null;
    }

    NativeObject result = new NativeObject();
    result.setParentScope(top);
    result.setPrototype(object.prototype);
    if (!bare) {
      result.defineProperty(ID, target, 0);
      result.defineProperty(REV, rev, 0);
    }
    result.defineProperty(REF, ref, 0);
    result.defineProperty(COLLECTION, collection, 0);
    result.defineProperty(RESOURCE_ID, id, 0);
    if (!bare) {
      result.defineProperty(RESOURCE_REV, resourceRev == Scriptable.NOT_FOUND ? rev : resourceRev, 0);
    }
    if (properties != Scriptable.NOT_FOUND) {
      result.defineProperty(PROPERTIES, properties, 0);
    }
    return result;
  }

  private static boolean matches(NativeArray array, String[] names) {
    if (array.getLength() != names.length) return false;
    for (int index = 0; index < names.length; index++) {
      if (hasAccessor(array, null, index) || !names[index].equals(array.get(index, array))) return false;
    }
    return true;
  }

  private record Builtin(String name, ScriptableObject constructor, ScriptableObject prototype) {
    Builtin(ScriptableObject standard, String name) {
      this(name, (ScriptableObject) standard.get(name, standard));
    }

    private Builtin(String name, ScriptableObject constructor) {
      this(name, constructor, (ScriptableObject) constructor.get("prototype", constructor));
    }

    boolean unchanged(ScriptContextScope top, ScriptableObject standard) {
      return !top.has(name, top) && own(standard, name) == constructor
          && own(constructor, "prototype") == prototype;
    }
  }

  private static boolean data(Object value) {
    return value != Scriptable.NOT_FOUND && value != ACCESSOR;
  }

  private static Object own(ScriptableObject object, String name) {
    if (object == null) return Scriptable.NOT_FOUND;
    return hasAccessor(object, name, 0) ? ACCESSOR : object.get(name, object);
  }

  private static boolean hasAccessor(ScriptableObject object, String name, int index) {
    return object.getGetterOrSetter(name, index, object, false) instanceof Callable
        || object.getGetterOrSetter(name, index, object, true) instanceof Callable;
  }
}
