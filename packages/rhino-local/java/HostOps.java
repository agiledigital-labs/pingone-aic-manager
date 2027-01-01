import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;
import org.mozilla.javascript.BaseFunction;
import org.mozilla.javascript.ConsString;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.Function;
import org.mozilla.javascript.JavaScriptException;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;
import org.mozilla.javascript.Wrapper;

/** Narrow Java bridge captured by trusted mocks, then removed before user code runs. */
public final class HostOps extends BaseFunction {
  private final ReferenceEnvelope referenceEnvelope;

  HostOps(ScriptContextScope scope) {
    referenceEnvelope = new ReferenceEnvelope(scope);
  }

  private static final SecureRandom RANDOM = new SecureRandom();
  static final java.util.List<String> DIGESTS =
      java.util.Arrays.asList("SHA-256", "SHA-384", "SHA-1", "SHA-512");

  // A real Java byte[], as AIC returns: the same NativeJavaArray a script gets
  // from java.lang.String#getBytes, which the shutter already allows.
  private static Object wrapBytes(Context cx, Scriptable scope, byte[] bytes) {
    return cx.getWrapFactory().wrap(cx, scope, bytes, byte[].class);
  }

  private static byte[] toBytes(Object value) {
    return (byte[]) Context.jsToJava(value, byte[].class);
  }

  @Override
  public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
    try {
      return dispatch(cx, scope, args);
    } catch (RuntimeException e) {
      throw e;
    } catch (Exception e) {
      throw Context.reportRuntimeError(e.toString());
    }
  }

  /**
   * True while Rhino is filling {@code JavaScriptException.details} from the thrown value.
   *
   * <p>The constructor calls {@code getDetails}, which calls the value's {@code toString}. That
   * call is the engine wrapping a throw, and it must not be tallied: an uncaught denial is the
   * measured HTTP 400, and a script that catches the denial and ignores it still grants. A
   * script's own {@code String(e)} is the same JS function with no {@code JavaScriptException}
   * frame, so call order is not the distinction. {@code <init>} is matched as well as {@code getDetails}: the
   * constructor is the frame that remains if {@code getDetails} is inlined into it. HotSpot
   * reconstructs inlined frames, so both names are normally present.
   */
  static boolean inExceptionDetails() {
    for (StackTraceElement frame : Thread.currentThread().getStackTrace()) {
      if (!"org.mozilla.javascript.JavaScriptException".equals(frame.getClassName())) {
        continue;
      }
      String method = frame.getMethodName();
      if ("getDetails".equals(method) || "<init>".equals(method)) {
        return true;
      }
    }
    return false;
  }

  private Object dispatch(Context cx, Scriptable scope, Object[] args) throws Exception {
    String op = (String) Context.jsToJava(args[0], String.class);
    switch (op) {
      // A context can refuse unmeasured writes to one of its scalar bindings.
      case "guardBinding": {
        ScriptContextScope target = (ScriptContextScope) args[1];
        target.guardBinding(Context.toString(args[2]), (Function) args[3]);
        return org.mozilla.javascript.Undefined.instance;
      }
      // A context measured only selected scalar properties of this object.
      // Unknown reads and writes must be tallied, even if a script catches them.
      case "measuredView": {
        final Scriptable target = (Scriptable) args[1];
        final Function fault = (Function) args[2];
        final Scriptable callbackScope = scope;
        ScriptableObject view = new ScriptableObject() {
          @Override public String getClassName() { return "Object"; }
          private Object deny(String member) {
            return fault.call(Context.getCurrentContext(), callbackScope, target,
                new Object[] {member});
          }
          @Override public Object get(String name, Scriptable start) {
            return target.has(name, target) ? target.get(name, target) : deny(name);
          }
          @Override public Object get(int index, Scriptable start) {
            return target.has(index, target) ? target.get(index, target) : deny("[" + index + "]");
          }
          @Override public void put(String name, Scriptable start, Object value) { deny(name); }
          @Override public void put(int index, Scriptable start, Object value) { deny("[" + index + "]"); }
          @Override public void delete(String name) { deny(name); }
          @Override public void delete(int index) { deny("[" + index + "]"); }
          @Override public Object[] getIds() { deny("enumeration"); return new Object[0]; }
          @Override public Object getDefaultValue(Class<?> hint) { return deny("valueOf"); }
        };
        view.setParentScope(scope);
        view.setPrototype(null);
        return view;
      }
      case "referenceEnvelopeInit":
        return referenceEnvelope.useHelper(cx, args[1]);
      case "referenceEnvelope":
        return referenceEnvelope.project(args[1], args[2]);
      // A real java.util.ArrayList holding a script array's elements, presented as AIC presents
      // a list (java/SequenceFacade.java). A script string is stored as a Java string, so the
      // list's own contains(), indexOf() and toString() answer as Java does; a script object is
      // stored as it is.
      case "javaList":
        return JavaCollections.list(cx, scope, args.length > 1 ? args[1] : null,
            args.length > 2 && Context.toBoolean(args[2]));
      // A real java.util.HashSet holding a script array's elements (node state keys).
      case "javaSet":
        return JavaCollections.set(cx, scope, args.length > 1 ? args[1] : null);
      // The elements of a list this harness handed out, as a new script array, or null when the
      // value is not such a list. The harness reads a list a script returned or grew this way.
      case "javaListItems":
        return JavaCollections.items(cx, scope, args.length > 1 ? args[1] : null);
      // A JSON text as the Java map or list AIC hands over (java/MapFacade.java).
      case "javaJson":
        return JavaCollections.json(cx, scope, (String) Context.jsToJava(args[1], String.class),
            args.length > 2 && Context.toBoolean(args[2]));
      // The entries of a map from "javaJson", as a script array of [key, value] pairs, or null when
      // the value is not one.
      case "javaMapEntries":
        return JavaCollections.entries(cx, scope, args.length > 1 ? args[1] : null);
      // Prelude only: the invalid-scope replacement asks whether this toString is Rhino's wrap.
      case "exceptionDetails":
        return Boolean.valueOf(inExceptionDetails());
      // NativeJavaMethod.scriptSignature (Rhino 1.7.14) names a Wrapper by
      // unwrap().getClass().getName() in Java, which does not consult the class
      // shutter, and otherwise names a Function "function". A regexp is
      // NativeRegExpCallable: typeof "object", not a Wrapper, and it implements
      // Function. Returning null means "not a Java instance" (a script object
      // is "object"). Script-visible getClass() would reflect java.lang.Class
      // and the class shutter would refuse the overload message itself.
      case "scriptSignatureName": {
        Object value = args.length > 1 ? args[1] : null;
        if (value instanceof Wrapper) {
          Object wrapped = ((Wrapper) value).unwrap();
          return wrapped == null ? null : wrapped.getClass().getName();
        }
        if (value instanceof Function) {
          return "function";
        }
        return null;
      }
      // Whether the value is a concatenation the script built, held bare or, from a top-level
      // variable, wrapped. AIC treats the two alike (measured 2026-12-27, docs/api/14).
      case "isConcatenation": {
        Object value = args.length > 1 ? args[1] : null;
        if (value instanceof Wrapper) value = ((Wrapper) value).unwrap();
        return Boolean.valueOf(value instanceof ConsString);
      }
      case "base64Encode": {
        // AIC's encode(byte[]) overload refuses a JS array (measured), where
        // most of the crypto methods convert one.
        Object raw = args[1] instanceof Wrapper ? ((Wrapper) args[1]).unwrap() : args[1];
        if (!(raw instanceof byte[])) {
          throw Context.reportRuntimeError("Cannot convert " + raw.getClass().getName() + "@"
              + Integer.toHexString(System.identityHashCode(raw)) + " to byte[]");
        }
        byte[] b = (byte[]) raw;
        boolean url = Context.toBoolean(args[2]);
        return url ? Base64.getUrlEncoder().withoutPadding().encodeToString(b)
            : Base64.getEncoder().encodeToString(b);
      }
      case "base64Decode": {
        String s = (String) Context.jsToJava(args[1], String.class);
        try {
          return wrapBytes(cx, scope, Context.toBoolean(args[2])
              ? Base64.getUrlDecoder().decode(s) : Base64.getDecoder().decode(s));
        } catch (IllegalArgumentException e) {
          // Thrown as a bare JS value so the mock can rethrow it without a
          // location suffix, as AIC reports it.
          throw new JavaScriptException(e.getMessage(), null, 0);
        }
      }
      case "utf8": return wrapBytes(cx, scope,
          ((String) Context.jsToJava(args[1], String.class)).getBytes(StandardCharsets.UTF_8));
      case "fromUtf8": return new String(toBytes(args[1]), StandardCharsets.UTF_8);
      case "uuid": return UUID.randomUUID().toString();
      case "randomInt32": return Integer.valueOf(RANDOM.nextInt());
      case "digest": {
        String alg = (String) Context.jsToJava(args[1], String.class);
        // AIC's list (measured); anything else is refused before it gets here.
        if (!DIGESTS.contains(alg)) {
          throw Context.reportRuntimeError("digest " + alg);
        }
        return wrapBytes(cx, scope, MessageDigest.getInstance(alg).digest(toBytes(args[2])));
      }
      case "hmac": {
        String alg = (String) Context.jsToJava(args[1], String.class);
        if (!DIGESTS.contains(alg)) {
          throw Context.reportRuntimeError("hmac " + alg);
        }
        Mac mac = Mac.getInstance("Hmac" + alg.replace("-", ""));
        mac.init(new SecretKeySpec(toBytes(args[2]), mac.getAlgorithm()));
        return wrapBytes(cx, scope, mac.doFinal(toBytes(args[3])));
      }
      case "aes": {
        Cipher c = Cipher.getInstance("AES/ECB/PKCS5Padding");
        c.init(Context.toBoolean(args[1]) ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE,
            new SecretKeySpec(toBytes(args[2]), "AES"));
        return wrapBytes(cx, scope, c.doFinal(toBytes(args[3])));
      }
      case "pbkdf2": {
        byte[] password = toBytes(args[1]);
        // AIC casts the salt rather than converting it, so a JS array fails
        // (measured); its message also names the webapp class loader.
        Object rawSalt = args[2] instanceof Wrapper ? ((Wrapper) args[2]).unwrap() : args[2];
        if (!(rawSalt instanceof byte[])) {
          throw new JavaScriptException("class " + rawSalt.getClass().getName() + " cannot be cast to class [B", null, 0);
        }
        byte[] salt = (byte[]) rawSalt;
        int iterations = ((Number) Context.jsToJava(args[3], Number.class)).intValue();
        int bits = ((Number) Context.jsToJava(args[4], Number.class)).intValue();
        String hash = (String) Context.jsToJava(args[5], String.class);
        // No wider than utils accepts.
        if (!DIGESTS.contains(hash)) {
          throw Context.reportRuntimeError("pbkdf2 " + hash);
        }
        PBEKeySpec spec = new PBEKeySpec(new String(password, StandardCharsets.UTF_8).toCharArray(), salt, iterations, bits);
        return wrapBytes(cx, scope, SecretKeyFactory.getInstance("PBKDF2WithHmac" + hash.replace("-", ""))
            .generateSecret(spec).getEncoded());
      }
      case "generateSecret": {
        // AIC's generated AES and HMAC keys are both 32 bytes (measured).
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return wrapBytes(cx, scope, bytes);
      }
      case "generateKeyPair": {
        String alg = (String) Context.jsToJava(args[1], String.class);
        // No wider than utils accepts.
        if (!"RSA".equals(alg) && !"ECDSA".equals(alg)) {
          throw Context.reportRuntimeError("generateKeyPair " + alg);
        }
        KeyPairGenerator gen = KeyPairGenerator.getInstance("ECDSA".equals(alg) ? "EC" : alg);
        if ("RSA".equals(alg)) gen.initialize(2048);
        if ("ECDSA".equals(alg)) gen.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair pair = gen.generateKeyPair();
        Scriptable result = cx.newObject(scope);
        ScriptableObject.putProperty(result, "privateKey", wrapBytes(cx, scope, pair.getPrivate().getEncoded()));
        ScriptableObject.putProperty(result, "publicKey", wrapBytes(cx, scope, pair.getPublic().getEncoded()));
        return result;
      }
      case "rsa": {
        boolean encrypt = Context.toBoolean(args[1]);
        byte[] key = toBytes(args[2]);
        byte[] data = toBytes(args[3]);
        // docs/api/12 (utils.crypto, verified 2026-09-29): RSA-2048, PKCS#8 private / X.509 public
        // keys, PKCS#1 v1.5 padding, which is the JDK default for "RSA" (RSA/ECB/PKCS1Padding).
        // The padding claim has no committed fixture (see that section).
        KeyFactory factory = KeyFactory.getInstance("RSA");
        Cipher cipher = Cipher.getInstance("RSA");
        cipher.init(encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE,
            encrypt ? factory.generatePublic(new X509EncodedKeySpec(key)) : factory.generatePrivate(new PKCS8EncodedKeySpec(key)));
        return wrapBytes(cx, scope, cipher.doFinal(data));
      }
      case "ecdsaSign": {
        byte[] key = toBytes(args[1]);
        Signature sig = Signature.getInstance("SHA256withECDSAinP1363Format");
        sig.initSign(KeyFactory.getInstance("EC").generatePrivate(new PKCS8EncodedKeySpec(key)), RANDOM);
        sig.update(toBytes(args[2])); return wrapBytes(cx, scope, sig.sign());
      }
      case "ecdsaVerify": {
        byte[] key = toBytes(args[1]);
        Signature sig = Signature.getInstance("SHA256withECDSAinP1363Format");
        sig.initVerify(KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(key)));
        sig.update(toBytes(args[2]));
        // AIC answers false for a DER signature rather than throwing (measured).
        try {
          return Boolean.valueOf(sig.verify(toBytes(args[3])));
        } catch (java.security.SignatureException e) {
          return Boolean.FALSE;
        }
      }
      default: throw Context.reportRuntimeError("unknown host operation: " + op);
    }
  }
}
